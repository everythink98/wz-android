import { inactiveNewTopics, inactiveReading } from '../../helpers/reading';
import { queryPlan, testReadAccess } from '../../helpers/readPlans';
import { nativeHostMocks } from '../nativeHostMocks';
jest.mock('@/platform/storage/readerDataStore', () => ({
  queryReaderCategories: jest.fn(async () => []),
  queryReaderPage: jest.fn(async () => ({ records: [] }))
}));
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createEmptyReaderState } from '@/domain/reader/readerRecordState';
import { projectTestAccountSessions, createSiteSessionStates } from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { cleanup } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import { DefaultTheme } from '@react-navigation/native';
import React from 'react';
import { BackHandler, Linking, Pressable, Text } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { placeholderRoutes } from './placeholderRoutes';
import { AppNavigator } from '@/app/AppNavigator';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import { useContentSourceQueryCleanup } from '@/app/useContentSourceQueryCleanup';
import {
  navigateMainTab,
  navigationRef,
  openLibraryRoute,
  openLinuxDoCreditRoute,
  openNodeSeekCreditsRoute,
  pushUserRoute
} from '@/app/appNavigation';
import type { FeedResponse, FeedSource, Topic, UserIdentity } from '@/domain/forum/models';
import { createTopicListItemStateStore } from '@/domain/forum/topicListItemState';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { FeedRoute, FeedRouteRuntimeProvider, type FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import { useFeedController } from '@/features/feed/useFeedController';
import { createTestFeedGateway, defaultControllerSources } from '../feed/feedGatewayFixture';
import { LibraryRoute } from '@/features/library/LibraryRoute';
import { LibraryRouteRuntimeProvider, type LibraryRouteRuntimeValue } from '@/features/library/LibraryRouteRuntime';
import { useReaderDataActionsController } from '@/features/library/useReaderDataActionsController';
import { MoreRoute } from '@/features/more/MoreRoute';
import { MoreRouteRuntimeProvider, type MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import { NodeSeekServicesPanel } from '@/features/more/components/NodeSeekServicesPanel';
import { SearchRoute } from '@/features/search/SearchRoute';
import { SearchRouteRuntimeProvider, type SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import { useSearchController } from '@/features/search/useSearchController';
import { TopicRoute } from '@/features/topic/TopicRoute';
import { TopicRouteRuntimeProvider, type TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import { createAppQueryClient, forumQueryKeys, forumQueryKind } from '@/platform/query/serverState';
import { queryReaderPage } from '@/platform/storage/readerDataStore';
import type { ReadGateway } from '@/sources/readGateway';
import { createTheme, fontFamilyValue } from '@/ui/theme/tokens';
import { pressTestIds, pressTexts, act, fireEvent, render, waitFor } from '../render';
import { createAppStyles } from '@/app/styles';
import { createTestTopic, testForumUser } from '../../helpers/topicFixtures';
import { disableYaohuo, disabledTopic, moreAccountServices, moreUtilityServices } from './sourceNavigationFixture';

jest.mock('react-native-webview', () => ({ WebView: () => null }));
jest.mock('@/features/feed/useFeedController', () => ({ useFeedController: jest.fn() }));
jest.mock('@/features/search/useSearchController', () => ({ useSearchController: jest.fn() }));
jest.mock('@/features/library/useReaderDataActionsController', () => ({
  useReaderDataActionsController: jest.fn()
}));
jest.mock('@/features/more/useBackupStatusController', () => ({
  useBackupStatusController: () => ({
    backupOperation: 'idle',
    exportBackupFile: jest.fn(),
    importBackupFile: jest.fn()
  })
}));
jest.mock('@/features/more/useDiagnosticLogController', () => ({
  useDiagnosticLogController: () => ({ diagnosticBusy: false, exportDiagnosticLogFile: jest.fn() })
}));

function mockManagementEntry(label: string, onPress: () => void) {
  return (
    <Pressable accessibilityLabel={`${label}管理内容源`} onPress={onPress}>
      <Text>{`${label}管理内容源`}</Text>
    </Pressable>
  );
}

let mockFeedScreenMountCount = 0;
let mockFeedOffset = 0;
let mockFeedLoadMoreCallbacks: ((() => void) | undefined)[] = [];
let mockFeedOpenTopic: ((topic: Topic) => void) | undefined;
let mockRealListScreen: 'feed' | 'search' | 'library' | undefined;
let mockMoreAccount: MoreRouteRuntimeValue['account'] | undefined;
let mockMoreLibrary: MoreRouteRuntimeValue['library'] | undefined;
let mockMoreThreshold = false;
function MockFeedScreen({
  scrollRef,
  feedHasMore,
  feedItems,
  feedSource,
  onFeedSourceChange,
  onLoadMore,
  onManageContentSources,
  onOpenTopic
}: {
  scrollRef?: React.Ref<{ getAbsoluteLastScrollOffset: () => number }>;
  feedHasMore?: boolean;
  feedItems?: Topic[];
  feedSource?: FeedSource;
  onFeedSourceChange?: (source: FeedSource) => void;
  onLoadMore?: () => void;
  onManageContentSources: () => void;
  onOpenTopic: (topic: Topic) => void;
}) {
  const [mount] = React.useState(() => ++mockFeedScreenMountCount);
  React.useImperativeHandle(scrollRef, () => ({ getAbsoluteLastScrollOffset: () => mockFeedOffset }), []);
  React.useLayoutEffect(() => {
    mockFeedLoadMoreCallbacks.push(onLoadMore);
    mockFeedOpenTopic = onOpenTopic;
  }, [onLoadMore, onOpenTopic]);
  return (
    <>
      {mockManagementEntry('首页', onManageContentSources)}
      {feedItems?.map((topic) => (
        <Text key={topic.id}>{topic.title}</Text>
      ))}
      {feedHasMore ? <Text>还有下一页</Text> : null}
      <Pressable testID="feed-test-select-v2ex" onPress={() => onFeedSourceChange?.('v2ex')}>
        <Text>{`首页来源 ${feedSource || 'all'} 挂载 ${mount}`}</Text>
      </Pressable>
    </>
  );
}

jest.mock('@/features/feed/FeedScreen', () => ({
  FeedScreen: (props: React.ComponentProps<typeof import('@/features/feed/FeedScreen').FeedScreen>) => {
    if (mockRealListScreen === 'feed') {
      const { FeedScreen } =
        jest.requireActual<typeof import('@/features/feed/FeedScreen')>('@/features/feed/FeedScreen');
      return <FeedScreen {...props} />;
    }
    return <MockFeedScreen {...props} />;
  }
}));
jest.mock('@/features/search/SearchScreen', () => ({
  SearchScreen: (props: React.ComponentProps<typeof import('@/features/search/SearchScreen').SearchScreen>) => {
    if (mockRealListScreen === 'search') {
      const { SearchScreen } = jest.requireActual<typeof import('@/features/search/SearchScreen')>(
        '@/features/search/SearchScreen'
      );
      return <SearchScreen {...props} />;
    }
    return mockManagementEntry('搜索', props.onManageContentSources);
  }
}));
jest.mock('@/features/library/LibraryScreen', () => ({
  LibraryScreen: (props: React.ComponentProps<typeof import('@/features/library/LibraryScreen').LibraryScreen>) => {
    if (mockRealListScreen === 'library') {
      const { LibraryScreen } = jest.requireActual<typeof import('@/features/library/LibraryScreen')>(
        '@/features/library/LibraryScreen'
      );
      return <LibraryScreen {...props} />;
    }
    return mockManagementEntry('收藏', props.onManageContentSources);
  }
}));
function mockMoreScreen({
  account,
  contentSourcesExpanded,
  onContentSourcesExpandedChange,
  utilities
}: {
  account: MoreRouteRuntimeValue['account'];
  contentSourcesExpanded: boolean;
  onContentSourcesExpandedChange: (expanded: boolean) => void;
  utilities: {
    library: MoreRouteRuntimeValue['library'];
    settings: { visible: boolean; changeVisible: (visible: boolean) => void };
  };
}) {
  mockMoreAccount = account;
  mockMoreLibrary = utilities.library;
  return (
    <>
      <Pressable
        accessibilityLabel={contentSourcesExpanded ? '收起内容源' : '展开内容源'}
        onPress={() => onContentSourcesExpandedChange(!contentSourcesExpanded)}
      >
        <Text>{contentSourcesExpanded ? '内容源面板已展开' : '内容源面板已折叠'}</Text>
      </Pressable>
      <Pressable
        accessibilityLabel={utilities.settings.visible ? '收起外观' : '展开外观'}
        accessibilityState={{ expanded: utilities.settings.visible }}
        onPress={() => utilities.settings.changeVisible(!utilities.settings.visible)}
      >
        <Text>{utilities.settings.visible ? '外观面板已展开' : '外观面板已折叠'}</Text>
      </Pressable>
      {mockMoreThreshold ? (
        <NodeSeekServicesPanel
          active={account.active}
          apiKeyAuthorized={false}
          apiKeyBusy={false}
          apiKeySaved={false}
          recoveryThreshold={3}
          theme={theme}
          onAuthorizeApiKey={jest.fn()}
          onClearApiKey={jest.fn()}
          onRecoveryThresholdChange={jest.fn()}
          onSaveApiKey={jest.fn(async () => false)}
        />
      ) : null}
    </>
  );
}
jest.mock('@/features/more/MoreScreen', () => ({ MoreScreen: mockMoreScreen }));

const readerData = createEmptyReaderData();
const disabledTopicReaderData = disableYaohuo(readerData);
const theme = createTheme(readerData.settings);
const styles = createAppStyles(
  theme,
  fontFamilyValue(readerData.settings.uiFontFamily),
  readerData.settings.uiFontScale ?? 1
);
const topicStateIndex = createTopicListItemStateStore(readerData);
const readGateway = {
  getTopic: jest.fn<ReadGateway['getTopic']>(),
  ...inactiveNewTopics,
  reading: inactiveReading(),
  getReadingBatch: async () => [],
  getCategories: async () => ({ items: [], errors: {} }),
  getFeed: async () => emptyFeed,
  ...testReadAccess((source, operation) => ({
    source,
    operation,
    state: 'ready',
    sessionEpoch: 0,
    lane: 'public',
    transport: 'native-no-cookie',
    cacheScope: 'public:test'
  }))
} as unknown as ReadGateway;
const emptyFeed: FeedResponse = { items: [], errors: {}, hasMore: false, nextPage: null };
const sessionViewModels = projectTestAccountSessions(createSiteSessionStates());

const feedRuntime = {
  enabledSources: readerData.settings.contentSources.filter((entry) => entry.enabled).map((entry) => entry.source),
  account: {
    accountSurfaceActive: false,
    readGateway,
    sessions: sessionViewModels,
    checkRestoredAccount: jest.fn(),
    requestReadVerification: jest.fn(async () => true),
    showYaohuoLogin: jest.fn()
  },
  catalogCategories: [],
  notify: jest.fn(),
  onInitialContentReady: jest.fn(),
  readerDataLoaded: true,
  topicStateIndex
} as FeedRouteRuntimeValue;
const FeedTestRuntimeContext = React.createContext(feedRuntime);
const searchRuntime = {
  enabledSources: feedRuntime.enabledSources,
  account: {
    ...feedRuntime.account,
    reconcileAccountStatus: jest.fn(async () => ({ status: 'stale' as const })),
    linuxDoVerificationVisible: false,
    readGateway,
    sessionViewModels
  },
  catalogCategories: [],
  notify: jest.fn(),
  topicStateIndex
} as SearchRouteRuntimeValue;
const libraryRuntime = {
  readingGateway: readGateway,
  enabledSources: [],
  notify: jest.fn(),
  reader: {
    commit: jest.fn(),
    data: { ...createEmptyReaderState(), ...readerData },
    dataRef: { current: { ...createEmptyReaderState(), ...readerData } },
    loaded: true
  },
  topicStateIndex
} as LibraryRouteRuntimeValue;
const libraryRuntimeWithSources: LibraryRouteRuntimeValue = { ...libraryRuntime, enabledSources: ['v2ex'] };
const moreRuntime = {
  account: {
    surfaces: { closeAll: jest.fn() },
    center: {
      command: (command: Parameters<MoreRouteRuntimeValue['account']['center']['command']>[0]) => {
        if (command.type === 'open-user') pushUserRoute(command.user, command.initialTab);
      },
      openCredits: openNodeSeekCreditsRoute,
      openLinuxDoStore: jest.fn(),
      openLinuxDoCredit: openLinuxDoCreditRoute,
      ...moreAccountServices()
    }
  },
  library: { open: openLibraryRoute },
  ...moreUtilityServices(readerData.settings)
} as unknown as MoreRouteRuntimeValue;

function FeedTab() {
  const runtime = React.useContext(FeedTestRuntimeContext);
  return (
    <FeedRouteRuntimeProvider value={runtime}>
      <FeedRoute />
    </FeedRouteRuntimeProvider>
  );
}

function SearchTab() {
  return (
    <SearchRouteRuntimeProvider value={searchRuntime}>
      <SearchRoute />
    </SearchRouteRuntimeProvider>
  );
}

function LibraryTab() {
  return (
    <LibraryRouteRuntimeProvider value={mockRealListScreen === 'library' ? libraryRuntimeWithSources : libraryRuntime}>
      <LibraryRoute />
    </LibraryRouteRuntimeProvider>
  );
}

function MoreTab() {
  return (
    <MoreRouteRuntimeProvider value={moreRuntime}>
      <MoreRoute />
    </MoreRouteRuntimeProvider>
  );
}

function TopicScreen(props: React.ComponentProps<typeof TopicRoute>) {
  return (
    <TopicRouteRuntimeProvider
      value={
        {
          enabledSources: [],
          account: { readGateway },
          reader: { data: disabledTopicReaderData }
        } as unknown as TopicRouteRuntimeValue
      }
    >
      <TopicRoute {...props} />
    </TopicRouteRuntimeProvider>
  );
}

function EmptyRoute() {
  return null;
}

type TestLinking = Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;

function Navigator({
  feedRuntimeValue = feedRuntime,
  queryClient,
  linking
}: {
  feedRuntimeValue?: FeedRouteRuntimeValue;
  queryClient?: QueryClient;
  linking?: TestLinking;
}) {
  const [client] = React.useState(
    () => queryClient ?? new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } })
  );
  const onReady = useAppDeepLinkNavigation(linking, undefined, {
    onDiscourseAuthRedirect: () => undefined,
    onInitialUrlRead: () => undefined
  });
  return (
    <QueryClientProvider client={client}>
      <SourceQueryCleanup runtime={feedRuntimeValue} />
      <FeedTestRuntimeContext.Provider value={feedRuntimeValue}>
        <AppNavigator
          hasUpdateBadge={false}
          hasUnreadNotifications={false}
          navigationTheme={DefaultTheme}
          FeedRouteComponent={FeedTab}
          loaders={{
            ...placeholderRoutes(EmptyRoute),
            Library: () => LibraryTab,
            more: () => MoreTab,
            search: () => SearchTab,
            Topic: () => TopicScreen
          }}
          styles={styles}
          theme={theme}
          onReady={onReady}
          onScreenChange={jest.fn()}
        />
      </FeedTestRuntimeContext.Provider>
    </QueryClientProvider>
  );
}

function SourceQueryCleanup({ runtime }: { runtime: FeedRouteRuntimeValue }) {
  useContentSourceQueryCleanup(runtime.enabledSources);
  return null;
}

function mockUseRealFeedController() {
  jest
    .mocked(useFeedController)
    .mockImplementation(
      jest.requireActual<typeof import('@/features/feed/useFeedController')>('@/features/feed/useFeedController')
        .useFeedController
    );
}

function mockUseRealSearchController() {
  jest
    .mocked(useSearchController)
    .mockImplementation(
      jest.requireActual<typeof import('@/features/search/useSearchController')>(
        '@/features/search/useSearchController'
      ).useSearchController
    );
}

function mockUseRealReaderDataActions() {
  jest
    .mocked(useReaderDataActionsController)
    .mockImplementation(
      jest.requireActual<typeof import('@/features/library/useReaderDataActionsController')>(
        '@/features/library/useReaderDataActionsController'
      ).useReaderDataActionsController
    );
}

async function renderNavigatorWithLinking() {
  const subscription = Linking.addEventListener('url', () => {});
  const addEventListener = jest.fn<TestLinking['addEventListener']>(() => subscription);
  const view = await render(<Navigator linking={{ addEventListener, getInitialURL: async () => null }} />);
  await waitFor(() => expect(navigationRef.isReady()).toBe(true));
  const emitTopicLink = () => {
    const [[, onUrl]] = addEventListener.mock.calls;
    onUrl({ url: disabledTopic.url });
  };
  const openLinkedTopic = () => {
    emitTopicLink();
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
  };
  return { addEventListener, openLinkedTopic, emitTopicLink, view };
}

async function withLinkedList(
  screen: 'feed' | 'search',
  run: (context: Awaited<ReturnType<typeof renderNavigatorWithLinking>>) => Promise<void>
) {
  mockRealListScreen = screen;
  if (screen === 'feed') mockUseRealFeedController();
  else mockUseRealSearchController();
  const context = await renderNavigatorWithLinking();
  try {
    await run(context);
  } finally {
    await context.view.unmount();
  }
}

async function expectSourcesOpen(view: Awaited<ReturnType<typeof render>>) {
  await waitFor(() => {
    expect(navigationRef.getCurrentRoute()?.name).toBe('more');
    expect(view.getByText('内容源面板已展开')).toBeTruthy();
  });
  await waitFor(() => expect(navigationRef.getCurrentRoute()?.params).toEqual({}));
}

describe('content-source management navigation', () => {
  beforeEach(() => {
    mockFeedScreenMountCount = 0;
    mockFeedOffset = 0;
    mockFeedLoadMoreCallbacks = [];
    mockFeedOpenTopic = undefined;
    mockRealListScreen = undefined;
    mockMoreAccount = undefined;
    mockMoreLibrary = undefined;
    jest.mocked(useFeedController).mockReturnValue({
      activeFeedState: {
        hasMore: false,
        loadMoreFailureSignal: 0,
        loadingMore: false,
        page: 1,
        refreshing: false
      },
      feedAllowsRemotePagination: false
    } as never);
    jest.mocked(useSearchController).mockReturnValue({ runSearch: jest.fn(), searchSource: 'all' } as never);
    jest.mocked(useReaderDataActionsController).mockReturnValue({
      clearHistory: jest.fn(),
      removeFollowedUser: jest.fn(),
      removeLibraryTopic: jest.fn()
    } as never);
  });

  afterEach(async () => {
    await cleanup();
  });

  it.each(['user', 'credits', 'ldc', 'library'] as const)(
    'ignores queued More %s shortcuts after leaving and restores them on return',
    async (destination) => {
      const view = await render(<Navigator />);
      try {
        await waitFor(() => expect(navigationRef.isReady()).toBe(true));
        await act(() => navigateMainTab('more'));
        const account = mockMoreAccount!;
        const library = mockMoreLibrary!;
        const user: UserIdentity = testForumUser('nodeseek', '7', 'alice');
        const open = () =>
          destination === 'user'
            ? account.center.command({ type: 'open-user', user })
            : destination === 'credits'
              ? account.center.openCredits({ userId: '7', currency: 'coin' })
              : destination === 'ldc'
                ? account.center.openLinuxDoCredit({ userId: '7' })
                : library.open('favorites');
        await act(() => {
          open();
          open();
          library.open('history');
        });
        expect(navigationRef.getRootState()?.routes.map((route) => route.name)).toEqual([
          'MainTabs',
          destination === 'user'
            ? 'User'
            : destination === 'credits'
              ? 'NodeSeekCredits'
              : destination === 'ldc'
                ? 'LinuxDoCredit'
                : 'Library'
        ]);
        if (destination === 'library')
          expect(navigationRef.getCurrentRoute()?.params).toEqual({ initialTab: 'favorites' });
        await act(() => navigationRef.goBack());
        await act(() => open());
        expect(navigationRef.getRootState()?.routes).toHaveLength(2);
      } finally {
        await view.unmount();
      }
    }
  );

  it.each(['appearance', 'threshold'] as const)(
    'lets hardware Back return from a warm topic when More had opened %s',
    async (control) => {
      mockMoreThreshold = control === 'threshold';
      const handlers = new Set<Parameters<typeof BackHandler.addEventListener>[1]>();
      const register = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, handler) => {
        handlers.add(handler);
        return { remove: () => handlers.delete(handler) };
      });
      const measure = jest
        .spyOn(nativeHostMocks.view, 'measureInWindow')
        .mockImplementation((callback) => callback(40, 200, 180, 36));
      const { openLinkedTopic, view } = await renderNavigatorWithLinking();
      const systemBack = () =>
        [...handlers]
          .reverse()
          .some((handler) => handler({ type: 'hardwareBackPress', timeStamp: Date.now() }) === true);
      const isExpanded = () =>
        control === 'appearance' ? Boolean(view.queryByText('外观面板已展开')) : Boolean(view.queryByLabelText('4 次'));
      try {
        await fireEvent.press(view.getByTestId('main-tab-more'));
        await fireEvent.press(view.getByLabelText(control === 'appearance' ? '展开外观' : '读取通道自愈阈值'));
        await waitFor(() => expect(isExpanded()).toBe(true));

        await act(async () => openLinkedTopic());
        expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
        if (control === 'threshold') expect(isExpanded()).toBe(false);
        await act(async () => expect(systemBack()).toBe(true));
        expect(navigationRef.getCurrentRoute()?.name).toBe('more');
        if (control === 'appearance') {
          expect(isExpanded()).toBe(true);
        } else {
          await waitFor(() => expect(isExpanded()).toBe(false));
          await fireEvent.press(view.getByLabelText('读取通道自愈阈值'));
          await waitFor(() => expect(isExpanded()).toBe(true));
        }

        if (control === 'threshold') await fireEvent(view.getByTestId('threshold-menu'), 'requestClose');
        else await act(async () => expect(systemBack()).toBe(true));
        expect(navigationRef.getCurrentRoute()?.name).toBe('more');
        await waitFor(() => expect(isExpanded()).toBe(false));
      } finally {
        await view.unmount();
        mockMoreThreshold = false;
        register.mockRestore();
        measure.mockRestore();
      }
    }
  );

  it.each<['feed' | 'search' | 'library', string]>([
    ['feed', '首页'],
    ['search', '搜索'],
    ['library', '收藏']
  ])('carries the %s route intent through the real stack and tabs exactly once', async (tab, label) => {
    const view = await render(<Navigator />);
    await waitFor(() => expect(navigationRef.isReady()).toBe(true));
    if (tab === 'library') {
      await act(async () => navigationRef.navigate('Library'));
    } else if (tab !== 'feed') {
      await fireEvent.press(view.getByTestId(`main-tab-${tab}`));
    }
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe(tab === 'library' ? 'Library' : tab));

    await fireEvent.press(view.getByLabelText(`${label}管理内容源`));

    await expectSourcesOpen(view);
    await fireEvent.press(view.getByLabelText('收起内容源'));
    if (tab === 'library') {
      await act(async () => navigationRef.navigate('Library'));
    } else {
      await fireEvent.press(view.getByTestId(`main-tab-${tab}`));
    }
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe(tab === 'library' ? 'Library' : tab));
    await act(async () => navigateMainTab('more'));

    await waitFor(() => expect(view.getByText('内容源面板已折叠')).toBeTruthy());
  });

  it('keeps a disabled topic link on its target until opening content-source management', async () => {
    const { openLinkedTopic, view } = await renderNavigatorWithLinking();
    await act(openLinkedTopic);
    expect(view.getByText('妖火已停用')).toBeTruthy();
    expect(navigationRef.getCurrentRoute()?.params).toMatchObject({
      topic: { source: 'yaohuo', id: disabledTopic.id }
    });
    await fireEvent.press(view.getByLabelText('管理内容源'));
    await expectSourcesOpen(view);
    expect(readGateway.getTopic).not.toHaveBeenCalled();
  });

  describe('home list retention', () => {
    const minute = 60_000;
    const first = { ...disabledTopic, title: '第一页' };
    const second = { ...first, id: '43', title: '第二页' };
    const latest = { ...first, id: '44', title: '更新后的首页' };
    let client: QueryClient;

    beforeEach(() => {
      mockUseRealFeedController();
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      client = createAppQueryClient();
    });

    afterEach(async () => {
      await cleanup();
      client.clear();
      focusManager.setFocused(undefined);
      jest.useRealTimers();
    });

    const elapse = (ms: number) =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });

    async function backgroundFor(ms: number) {
      await act(() => focusManager.setFocused(false));
      await elapse(ms);
      await act(() => focusManager.setFocused(true));
    }

    async function openHome(getFeed: ReadGateway['getFeed']) {
      const runtime = { ...feedRuntime, account: { ...feedRuntime.account, readGateway: { ...readGateway, getFeed } } };
      const view = await render(<Navigator feedRuntimeValue={runtime} queryClient={client} />);
      await waitFor(() => expect(view.getByText(first.title)).toBeTruthy());
      return view;
    }

    it.each([
      { background: 0, offset: 0, refresh: false },
      { background: 30 * minute, offset: 0, refresh: false },
      { background: 30 * minute + 1, offset: 0, refresh: true },
      { background: 45 * minute, offset: 920, refresh: false }
    ])(
      'returns from Topic after a long read and $background ms in the background at offset $offset',
      async ({ background, offset, refresh }) => {
        const getFeed = jest
          .fn<ReadGateway['getFeed']>()
          .mockResolvedValueOnce({ items: [first], errors: {}, hasMore: true, nextPage: 2 })
          .mockResolvedValueOnce({ items: [second], errors: {}, hasMore: true, nextPage: 3, nextCursor: 'continue' })
          .mockResolvedValue({ ...emptyFeed, items: [latest] });
        const view = await openHome(getFeed);
        await actAndWait(() => mockFeedLoadMoreCallbacks.at(-1)!());
        await waitFor(() => expect(view.getByText(second.title)).toBeTruthy());
        mockFeedOffset = offset;
        await act(() => mockFeedOpenTopic!(second));
        expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
        expect(view.getByText('妖火已停用')).toBeTruthy();
        await elapse(40 * minute);
        if (background) await backgroundFor(background);
        expect(getFeed).toHaveBeenCalledTimes(2);
        expect(readGateway.getTopic).not.toHaveBeenCalled();
        await fireEvent.press(view.getByText('返回'));
        await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('feed'));
        await waitFor(() => expect(view.getByText(refresh ? latest.title : second.title)).toBeTruthy());
        expect(getFeed.mock.calls.map(([request]) => request.page)).toEqual(refresh ? [1, 2, 1] : [1, 2]);
        expect(mockFeedScreenMountCount).toBe(1);
        if (!refresh) {
          await actAndWait(() => mockFeedLoadMoreCallbacks.at(-1)!());
          expect(getFeed.mock.calls[2][0]).toMatchObject({ page: 3, cursor: 'continue' });
        }
      }
    );

    it('discards a slow automatic refresh when the reader starts scrolling and keeps the original cursor', async () => {
      const page = (id: number, title: string, more_topics_url?: string) =>
        Response.json({
          topic_list: { topics: [{ id, title, created_at: '2026-10-10T12:00:00Z', posts_count: 1 }], more_topics_url }
        });
      const delayed = Promise.withResolvers<Response>();
      // Delay the provider so the aggregate still decides whether to accept
      // the replacement. A nonsequential cursor distinguishes it from page 2.
      const fetchPage = jest
        .fn<(page: string | null) => Promise<Response>>()
        .mockResolvedValueOnce(page(42, first.title, '/latest?page=7'))
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValueOnce(page(43, second.title));
      const gateway = createTestFeedGateway(async (url) => {
        const params = new URL(url).searchParams;
        return params.has('order') ? fetchPage(params.get('page')) : Response.json({ topic_list: { topics: [] } });
      });
      const runtime = {
        ...feedRuntime,
        enabledSources: defaultControllerSources,
        account: { ...feedRuntime.account, readGateway: gateway }
      };
      const view = await render(<Navigator feedRuntimeValue={runtime} queryClient={client} />);
      await view.findByText(first.title);
      await backgroundFor(31 * minute);
      expect(fetchPage).toHaveBeenCalledTimes(2);
      expect(view.getByText(first.title)).toBeTruthy();
      mockFeedOffset = 120;
      await act(() => delayed.resolve(page(44, latest.title)));
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(view.queryByText(latest.title)).toBeNull();
      expect(view.getByText(first.title)).toBeTruthy();
      await actAndWait(() => mockFeedLoadMoreCallbacks.at(-1)!());
      expect(fetchPage).toHaveBeenNthCalledWith(3, '7');
      await view.findByText(second.title);
    });

    it('keeps a partial home list when an account check changes the read plan off screen', async () => {
      const getFeed = jest
        .fn<ReadGateway['getFeed']>()
        .mockImplementationOnce(async (...args) => {
          const { opening, signal } = args[0];
          if (opening?.phase === 'preview') opening.publish({ phase: 'preview', items: [first], errors: {} });
          await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
          return emptyFeed;
        })
        .mockResolvedValue({ ...emptyFeed, items: [first, second] });
      const view = await openHome(getFeed);
      await fireEvent.press(view.getByTestId('main-tab-more'));
      const gateway = {
        ...readGateway,
        getFeed,
        ...testReadAccess((source, operation) =>
          source === 'nodeseek' ? queryPlan(source, operation, 'confirmed') : readGateway.getReadPlan(source, operation)
        )
      };
      const runtime = { ...feedRuntime, account: { ...feedRuntime.account, readGateway: gateway } };
      await view.rerender(<Navigator feedRuntimeValue={runtime} queryClient={client} />);
      await elapse(6 * minute);
      expect(getFeed).toHaveBeenCalledTimes(1);
      expect(
        client.getQueriesData({ queryKey: forumQueryKeys.feedPrefix('all') }).map(([, data]) => data)
      ).toMatchObject([{ pages: [{ items: [first] }] }]);
      await fireEvent.press(view.getByTestId('main-tab-feed'));
      await view.findByText(second.title);
      expect(getFeed.mock.calls[1][0].opening?.items).toEqual([first]);
    });

    it('releases the old list and a failed first read after five minutes off screen', async () => {
      const getFeed = jest
        .fn<ReadGateway['getFeed']>()
        .mockResolvedValueOnce({ ...emptyFeed, items: [first] })
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({ ...emptyFeed, items: [latest] });
      const view = await openHome(getFeed);
      await fireEvent.press(view.getByTestId('feed-test-select-v2ex'));
      await waitFor(() =>
        expect(
          client.getQueryCache().find({ queryKey: forumQueryKeys.feedPrefix('v2ex'), exact: false })?.state.status
        ).toBe('error')
      );
      await fireEvent.press(view.getByTestId('main-tab-more'));
      await elapse(6 * minute);
      expect(client.getQueryCache().findAll({ predicate: (q) => forumQueryKind(q.queryKey) === 'feed' })).toHaveLength(
        0
      );
      await fireEvent.press(view.getByTestId('main-tab-feed'));
      await waitFor(() => expect(view.getByText(latest.title)).toBeTruthy());
      expect(getFeed.mock.calls.map(([request]) => request.source)).toEqual(['all', 'v2ex', 'v2ex']);
    });
  });

  it('keeps trusted home items through source changes without reusing the old cursor', async () => {
    mockUseRealFeedController();
    const retained: Topic = {
      ...disabledTopic,
      source: 'v2ex',
      id: '123',
      title: '仍启用来源的首页主题',
      url: 'https://www.v2ex.com/t/123'
    };
    const restored = { ...disabledTopic, title: '重新启用来源的新主题' };
    const disabledRead = Promise.withResolvers<FeedResponse>();
    const restoredRead = Promise.withResolvers<FeedResponse>();
    const getFeed = jest
      .fn<ReadGateway['getFeed']>()
      .mockResolvedValueOnce({
        items: [retained, disabledTopic],
        errors: {},
        hasMore: true,
        nextPage: 2,
        nextCursor: 'previous-aggregate-cursor'
      })
      .mockReturnValueOnce(disabledRead.promise)
      .mockReturnValue(restoredRead.promise);
    const initialRuntime = {
      ...feedRuntime,
      account: { ...feedRuntime.account, readGateway: { ...readGateway, getFeed } }
    };
    const { enabledSources } = projectContentSourcePreferences(disabledTopicReaderData.settings.contentSources);
    const disabledRuntime = {
      ...initialRuntime,
      enabledSources
    };
    const view = await render(<Navigator feedRuntimeValue={initialRuntime} />);
    try {
      await waitFor(() => expect(view.getByText(retained.title)).toBeTruthy());
      expect(view.getByText(disabledTopic.title)).toBeTruthy();
      expect(view.getByText('还有下一页')).toBeTruthy();

      await fireEvent.press(view.getByTestId('main-tab-more'));
      await view.rerender(<Navigator feedRuntimeValue={disabledRuntime} />);
      await fireEvent.press(view.getByTestId('main-tab-feed'));
      await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
      expect(view.getByText('首页来源 all 挂载 2')).toBeTruthy();
      expect(view.getByText(retained.title)).toBeTruthy();
      expect(view.queryByText(disabledTopic.title)).toBeNull();
      expect(view.queryByText('还有下一页')).toBeNull();

      await act(async () => disabledRead.reject(new Error('fixture read failed')));
      expect(view.getByText(retained.title)).toBeTruthy();
      expect(view.queryByText('还有下一页')).toBeNull();

      await fireEvent.press(view.getByTestId('main-tab-more'));
      await view.rerender(<Navigator feedRuntimeValue={initialRuntime} />);
      await fireEvent.press(view.getByTestId('main-tab-feed'));
      await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));
      expect(view.getByText(retained.title)).toBeTruthy();
      expect(view.queryByText(disabledTopic.title)).toBeNull();
      expect(view.queryByText('还有下一页')).toBeNull();

      await act(async () => restoredRead.resolve({ ...emptyFeed, items: [retained, restored] }));
      await waitFor(() => expect(view.getByText(restored.title)).toBeTruthy());
      expect(getFeed.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, undefined, undefined]);
    } finally {
      disabledRead.resolve(emptyFeed);
      restoredRead.resolve(emptyFeed);
    }
  });

  it('keeps the pending load-more action usable across a catalog update', async () => {
    const loadFeed = jest.fn(async () => undefined);
    jest.mocked(useFeedController).mockImplementation(
      () =>
        ({
          activeFeedState: {
            hasMore: true,
            loadMoreFailureSignal: 0,
            loadingMore: false,
            page: 1,
            refreshing: false
          },
          feedAllowsRemotePagination: true,
          loadFeed
        }) as never
    );
    const view = await render(<Navigator />);
    const firstCallback = mockFeedLoadMoreCallbacks.at(-1);

    await view.rerender(
      <Navigator
        feedRuntimeValue={{ ...feedRuntime, catalogCategories: [{ source: 'v2ex', id: 'qna', name: '问与答' }] }}
      />
    );

    await actAndWait(() => firstCallback!());
    expect(loadFeed).toHaveBeenCalledTimes(1);
  });

  it.each(['open', 'queued-option'] as const)(
    'retires a %s feed filter menu when a warm link opens a topic',
    async (mode) => {
      await withLinkedList('feed', async ({ addEventListener, emitTopicLink, view }) => {
        await pressTestIds(view, 'feed-source-v2ex', 'feed-list-filter');
        await fireEvent.press(view.getByLabelText('最新'));
        await fireEvent.press(view.getByTestId('feed-list-filter'));
        expect(view.getByLabelText('关闭列表筛选菜单')).toBeTruthy();

        expect(addEventListener).toHaveBeenCalledTimes(1);
        await act(async () => {
          emitTopicLink();
          if (mode === 'queued-option') {
            expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
            await fireEvent.press(view.getByLabelText('最热', { includeHiddenElements: true }));
          }
        });
        await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Topic'));
        expect(view.queryByLabelText('关闭列表筛选菜单', { includeHiddenElements: true })).toBeNull();

        await act(() => navigationRef.goBack());
        expect(view.getByTestId('feed-list-filter').props.accessibilityValue).toEqual({ text: '最新' });
        expect(view.queryByLabelText('关闭列表筛选菜单', { includeHiddenElements: true })).toBeNull();
        await fireEvent.press(view.getByTestId('feed-list-filter'));
        await fireEvent.press(view.getByLabelText('最热'));
        expect(view.getByTestId('feed-list-filter').props.accessibilityValue).toEqual({ text: '最热' });
      });
    }
  );

  it.each(['open', 'queued-apply'] as const)(
    'retires a %s search filter draft when a warm link opens a topic',
    async (mode) => {
      await withLinkedList('search', async ({ addEventListener, emitTopicLink, view }) => {
        await pressTestIds(view, 'main-tab-search', 'search-source-v2ex');
        await fireEvent.changeText(view.getByPlaceholderText('输入关键词'), '回到搜索');
        await fireEvent.press(view.getByTestId('search-filter-trigger'));
        await pressTexts(view, '相关', '确认筛选');

        await fireEvent.press(view.getByLabelText('打开搜索筛选，当前相关'));
        await fireEvent.press(view.getByText('最新'));
        if (mode === 'open') {
          await fireEvent.press(view.getByTestId('search-filter-node'));
          expect(view.getByTestId('search-filter-node-query')).toBeTruthy();
        }

        expect(addEventListener).toHaveBeenCalledTimes(1);
        await act(async () => {
          emitTopicLink();
          if (mode === 'queued-apply') {
            expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
            await fireEvent.press(view.getByText('确认筛选', { includeHiddenElements: true }));
          }
        });
        await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Topic'));
        expect(view.queryByTestId('search-filter-close', { includeHiddenElements: true })).toBeNull();

        await act(() => navigationRef.goBack());
        expect(view.getByDisplayValue('回到搜索')).toBeTruthy();
        expect(view.queryByTestId('search-filter-close', { includeHiddenElements: true })).toBeNull();
        await fireEvent.press(view.getByLabelText('打开搜索筛选，当前相关'));
        expect(view.getByRole('radio', { name: '相关', checked: true })).toBeTruthy();
        expect(view.queryByTestId('search-filter-node-query')).toBeNull();
      });
    }
  );

  it.each([
    { action: 'submit', leave: true },
    { action: 'submit', leave: false },
    { action: 'remove', leave: true },
    { action: 'remove', leave: false }
  ] as const)('persists Search $action only while focused (leave: $leave)', async ({ action, leave }) => {
    mockRealListScreen = 'search';
    mockUseRealSearchController();
    const historyKey = 'reader-search-history';
    const history = await AsyncStorage.getItem(historyKey);
    const saved = '已有搜索';
    const query = '新搜索';
    await AsyncStorage.setItem(historyKey, JSON.stringify([saved]));
    const { openLinkedTopic, view } = await renderNavigatorWithLinking();
    try {
      await fireEvent.press(view.getByTestId('main-tab-search'));
      await fireEvent(view.getByTestId('search-screen'), 'layout', {
        nativeEvent: { layout: { width: 400, height: 800, x: 0, y: 0 } }
      });
      await waitFor(() => expect(view.getByText(saved)).toBeTruthy());
      if (action === 'submit') await fireEvent.changeText(view.getByPlaceholderText('输入关键词'), query);

      await act(async () => {
        if (leave) openLinkedTopic();
        if (action === 'submit') {
          await fireEvent(view.getByPlaceholderText('输入关键词', { includeHiddenElements: true }), 'submitEditing', {
            nativeEvent: { text: query }
          });
        } else {
          await fireEvent.press(view.getByLabelText(`删除最近搜索 ${saved}`, { includeHiddenElements: true }));
        }
      });
      if (leave) await act(() => navigationRef.goBack());
      if (action === 'submit') expect(view.getByDisplayValue(query)).toBeTruthy();
      if (!leave) {
        await waitFor(async () => {
          expect(await AsyncStorage.getItem(historyKey)).toBe(
            JSON.stringify(action === 'submit' ? [query, saved] : [])
          );
        });
      } else {
        expect(await AsyncStorage.getItem(historyKey)).toBe(JSON.stringify([saved]));
      }
    } finally {
      await view.unmount();
      if (history === null) await AsyncStorage.removeItem(historyKey);
      else await AsyncStorage.setItem(historyKey, history);
    }
  });

  it.each([
    { tab: 'history', button: '清空历史', command: { type: 'clear-history' } },
    { tab: 'favorites', button: '取消收藏', command: { type: 'delete', collection: 'favorites', keys: ['v2ex:7'] } }
  ] as const)(
    'retires the library $tab confirmation across a warm topic link and back',
    async ({ tab, button, command }) => {
      mockRealListScreen = 'library';
      mockUseRealReaderDataActions();
      const localTopic: Topic = {
        ...disabledTopic,
        source: 'v2ex',
        id: '7',
        title: '本机已保存的主题',
        url: 'https://www.v2ex.com/t/7'
      };
      jest.mocked(queryReaderPage).mockResolvedValueOnce({ records: [{ topic: localTopic, savedAt: '2026-01-01' }] });
      const reader = libraryRuntimeWithSources.reader;
      const original = reader.data;
      const fixture = {
        ...original,
        counts: { ...original.counts, [tab]: 1 },
        [tab]: { 'v2ex:7': true }
      };
      reader.data = fixture;
      reader.dataRef.current = fixture;
      const commit = jest.mocked(reader.commit);
      commit.mockClear();
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => {});
      const { emitTopicLink, view } = await renderNavigatorWithLinking();
      const requestConfirmation = async () => {
        await fireEvent.press(view.getByLabelText(button));
        const confirm = alert.mock.calls.at(-1)?.[2]?.find((item) => item.style === 'destructive')?.onPress;
        if (!confirm) throw new Error('找不到资料库确认按钮');
        return confirm;
      };
      try {
        await act(() => {
          expect(openLibraryRoute(tab)).toBe(true);
        });
        await waitFor(() => expect(view.getByLabelText(button)).toBeTruthy());
        const previousConfirm = await requestConfirmation();

        await act(async () => emitTopicLink());
        await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Topic'));
        await act(() => previousConfirm());
        expect(commit).not.toHaveBeenCalled();

        await act(() => navigationRef.goBack());
        await act(() => previousConfirm());
        expect(commit).not.toHaveBeenCalled();

        const currentConfirm = await requestConfirmation();
        await act(() => currentConfirm());
        expect(commit).toHaveBeenCalledTimes(1);
        expect(commit).toHaveBeenCalledWith(expect.objectContaining(command));
      } finally {
        alert.mockRestore();
        reader.data = original;
        reader.dataRef.current = original;
        await view.unmount();
      }
    }
  );

  it('deletes only the selected history entry while focused and stays in the library', async () => {
    mockRealListScreen = 'library';
    mockUseRealReaderDataActions();
    jest.mocked(queryReaderPage).mockResolvedValueOnce({
      records: ['7', '8'].map((id) => ({
        topic: createTestTopic('v2ex', id, {}),
        savedAt: '2026-01-01T00:00:00.000Z',
        visitCount: 1
      }))
    });
    const commit = jest.mocked(libraryRuntimeWithSources.reader.commit);
    commit.mockClear();
    const { openLinkedTopic, view } = await renderNavigatorWithLinking();
    try {
      await act(() => openLibraryRoute('history'));
      await waitFor(() => expect(view.getAllByLabelText('删除')).toHaveLength(2));
      await act(async () => {
        openLinkedTopic();
        await fireEvent.press(view.getAllByLabelText('删除', { includeHiddenElements: true })[1]);
      });
      expect(commit).not.toHaveBeenCalled();

      await act(() => navigationRef.goBack());
      await fireEvent.press(view.getAllByLabelText('删除')[1]);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(commit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'delete', collection: 'history', keys: ['v2ex:8'] })
      );
      expect(navigationRef.getCurrentRoute()?.name).toBe('Library');
    } finally {
      await view.unmount();
    }
  });
});
