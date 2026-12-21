import { inactiveReading } from '../../helpers/reading';
import { checkedAccountSnapshot } from '../../helpers/accountSessions';
import { queryPlan, testReadAccess } from '../../helpers/readPlans';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { actStart, actAndWait } from '../../helpers/actAndWait';
import { createRoot } from 'test-renderer';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { useAppRuntime } from '@/app/useAppRuntime';
import { navigationRef } from '@/app/appNavigation';
import { AppComposition } from '@/app/AppComposition';
import { AppNavigator } from '@/app/AppNavigator';
import * as appRoutesModule from '@/app/AppRoutes';
import { useAppStartupRuntime } from '@/app/useAppStartupRuntime';
import { setStartupTimingRecorder, type StartupPhase } from '@/platform/diagnostics/startupTiming';
import { useInitialForegroundRuntime } from '@/app/useInitialForegroundRuntime';
import type { ReaderData } from '@/domain/reader/readerData';
import { createEmptyReaderState, type ReaderChange, type ReaderCommand } from '@/domain/reader/readerRecordState';
import { useFeedController } from '@/features/feed/useFeedController';
import { LibraryRoute } from '@/features/library/LibraryRoute';
import { MoreRoute } from '@/features/more/MoreRoute';
import { ReadingSettingsRoute } from '@/features/more/ReadingSettingsRoute';
import { NetworkSettingsRoute } from '@/features/more/NetworkSettingsRoute';
import { NodeSeekCreditsRoute } from '@/features/more/NodeSeekCreditsRoute';
import { LinuxDoCreditRoute } from '@/features/more/LinuxDoCreditRoute';
import { StoreRoute } from '@/features/store/StoreRoute';
import { NotificationsRoute } from '@/features/notifications/NotificationRoute';
import { NotificationRouteRuntimeProvider } from '@/features/notifications/NotificationRouteRuntime';
import { NavigationContainer } from '@react-navigation/native';
import { SearchRoute } from '@/features/search/SearchRoute';
import type { ReadGateway } from '@/sources/readGateway';
import { discourseEmojiUrlMapFromData } from '@/sources/discourse/reactions';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import React from 'react';
import { View } from 'react-native';
import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import type { Category, Topic } from '@/domain/forum/models';
import type { DiscourseReadingState } from '@/domain/forum/discourseReading';
import { selectTopicListItemState } from '@/domain/forum/topicListItemState';
import { createDiscourseReadingRuntime, discourseReadingQueryKey } from '@/platform/query/discourseReadingRuntime';
import { TopicListCard } from '@/ui/topic/TopicCard';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import {
  accountSessionSnapshotFromEvent,
  createAccountSessionSnapshot,
  createAccountSessionViewModel
} from '@/domain/session/siteSessionState';
import { saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import type { Fetcher } from '@/platform/network/request';
import { notificationPermissionGranted } from '@/platform/notifications/notificationSystem';
import { render, fireEvent, within } from '../render';
import { accountQueryKeys, appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { formatAppUpdateDownloadProgress, type AppUpdateDownloadProgress } from '@/platform/update/appUpdate';
import { webViewMessage } from '../../helpers/nativeEvents';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { createTestTopic, testForumUser } from '../../helpers/topicFixtures';

const mockUseAccountRuntime = jest.fn();
const mockLinuxDoSession = createAccountSessionViewModel(createAccountSessionSnapshot('linuxdo'));
const mockShowLinuxDoVerification = jest.fn<(_message?: string, _recovery?: ReadRecovery) => Promise<boolean>>(
  async () => true
);
const mockNotify = jest.fn<(message?: string) => void>();
const mockUseNotificationsRuntime =
  jest.fn<
    (
      options: Parameters<typeof import('@/features/notifications/useNotificationsRuntime').useNotificationsRuntime>[0]
    ) => void
  >();
let mockActualReader = false;
let mockActualAccount = false;
let mockActualNetwork = false;
let mockActualNotifications = false;
let mockStableBoundaries = false;
let mockUpdateProgress: AppUpdateDownloadProgress | null = null;
let mockNetworkReady = false;
const mockNetworkFetcher = jest.fn<Fetcher>();
const mockEnsureNetworkProxyReady = jest.fn<() => Promise<void>>();
const mockApplyNetworkProxy = jest.fn<() => Promise<unknown>>();
const mockLoadReader = jest.fn<() => Promise<import('@/domain/reader/readerRecordState').ReaderState>>();
const mockImportReader = jest.fn<() => Promise<import('@/domain/reader/readerRecordState').ReaderState>>();
const mockCommitReader = jest.fn<(command: ReaderCommand) => Promise<ReaderChange>>();
jest.mock('@/platform/storage/readerDataStore', () => ({
  loadReaderState: () => mockLoadReader(),
  subscribeReaderStorageFreeze: () => jest.fn(),
  importReaderDataBackup: () => mockImportReader(),
  commitReaderCommand: (command: ReaderCommand) => mockCommitReader(command)
}));
const renderHook: typeof renderNativeHook = (callback, options) =>
  renderNativeHook(callback, { wrapper: QueryTestWrapper, ...options });
const mockUseAppUpdateRuntime = jest.fn();
const mockHandleNavigationReady = jest.fn();
const mockNotificationNavigationReady = jest.fn();
let mockReaderData: ReaderData | undefined;
let mockReaderDataLoaded = true;
let mockSessionsReady = true;
let mockInitialForegroundReady = false;
let mockFeedContentReady = false;
let mockScreen = 'feed';
let mockDiscourseReading: ReadGateway['reading'] | undefined;
const mockReadGateway = {
  reading: inactiveReading(),
  getReadingBatch: async () => [],
  getTopic: jest.fn(),
  getUserDetails: jest.fn(),
  getEmojiUrls: jest.fn(),
  ...testReadAccess((source, operation) => ({
    source,
    operation,
    state: 'ready',
    lane: 'public',
    transport: 'native-no-cookie',
    sessionEpoch: source === 'v2ex' ? 0 : mockForumSessionEpochs[source],
    cacheScope: 'public:fixture'
  })),
  getFeed: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null })),
  getCategories: jest.fn<ReadGateway['getCategories']>(async () => ({ items: [], errors: {} }))
};
let mockForumSessionEpochs = { linuxdo: 7, nodeseek: 7, yaohuo: 7 };
const mockOnFeedInitialContentReady = jest.fn(() => {
  mockInitialForegroundReady = true;
  mockFeedContentReady = true;
});

jest.mock('@/app/useAppLifecycleRuntime', () => ({
  useAppLifecycleRuntime: () => {
    const ReactModule = require('react') as typeof React;
    const value = {
      appActive: true,
      initialAuthDeepLinkSettled: true,
      getCurrentScreen: jest.fn(() => mockScreen),
      getPublishedRecoveryRoute: jest.fn(),
      height: 800,
      initialForegroundReady: mockInitialForegroundReady,
      feedContentReady: mockFeedContentReady,
      loginNavigation: {},
      notify: mockNotify,
      onCatalogSettled: jest.fn(),
      onFeedInitialContentReady: mockOnFeedInitialContentReady,
      onReady: mockHandleNavigationReady,
      onScreenChange: jest.fn(),
      openUserRoute: jest.fn(),
      subscribeNavigation: () => () => undefined,
      width: 400
    };
    const stable = ReactModule.useRef(value);
    return mockStableBoundaries ? stable.current : value;
  }
}));

jest.mock('@/app/useReaderRuntime', () => ({
  useReaderRuntime: (options: Parameters<typeof import('@/app/useReaderRuntime').useReaderRuntime>[0]) => {
    if (mockActualReader)
      return jest
        .requireActual<typeof import('@/app/useReaderRuntime')>('@/app/useReaderRuntime')
        .useReaderRuntime(options);
    const { createEmptyReaderData } =
      jest.requireActual<typeof import('@/domain/reader/readerData')>('@/domain/reader/readerData');
    const readerData = (mockReaderData ||= createEmptyReaderData());
    const { projectReaderSources, commitContentSources } = jest.requireActual<
      typeof import('@/domain/reader/contentSourcePreferences')
    >('@/domain/reader/contentSourcePreferences');
    const ReactModule = require('react') as typeof React;
    const preferences = readerData.settings.contentSources;
    const trusted = mockReaderDataLoaded;
    const contentSources = ReactModule.useMemo(
      () => projectReaderSources(preferences, trusted ? commitContentSources(preferences) : undefined),
      [preferences, trusted]
    );
    return {
      commitReaderData: jest.fn(),
      updateSettings: jest.fn(),
      contentSources,
      readerData,
      readerDataLoaded: mockReaderDataLoaded,
      readerStatus: mockReaderDataLoaded ? 'ready' : 'loading',
      readerDataRef: { current: readerData },
      replaceReaderData: jest.fn(),
      waitForReaderDataSave: jest.fn(async () => undefined)
    };
  }
}));

jest.mock('@/platform/network/networkProxy', () => ({
  ...jest.requireActual<typeof import('@/platform/network/networkProxy')>('@/platform/network/networkProxy'),
  applyNetworkProxy: () => mockApplyNetworkProxy()
}));

jest.mock('@/platform/network/useNetworkProxyRuntime', () => ({
  useNetworkProxyRuntime: (
    options: Parameters<typeof import('@/platform/network/useNetworkProxyRuntime').useNetworkProxyRuntime>[0]
  ) => {
    if (mockActualNetwork)
      return jest
        .requireActual<typeof import('@/platform/network/useNetworkProxyRuntime')>(
          '@/platform/network/useNetworkProxyRuntime'
        )
        .useNetworkProxyRuntime({ ...options, baseFetcher: mockNetworkFetcher });
    const ReactModule = require('react') as typeof React;
    const value = {
      activeProfile: null,
      applyError: '',
      applyStatus: 'loading',
      deleteProxyProfile: jest.fn(),
      ensureNetworkProxyReady: mockEnsureNetworkProxyReady,
      readCurrentNetworkProxyStatus:
        (): import('@/platform/network/useNetworkProxyRuntime').CurrentNetworkProxyStatus => ({
          mode: 'system',
          applyKind: mockNetworkReady ? 'applied' : 'loading',
          blockMessage: mockNetworkReady ? '' : '代理状态读取中。'
        }),
      loaded: mockNetworkReady,
      networkProxyFetcher: mockNetworkFetcher,
      proxyState: { enabled: false, activeId: null, profiles: [] },
      selectProxyProfile: jest.fn(),
      setNetworkMode: jest.fn(),
      summary: '代理状态读取中',
      upsertProxyProfile: jest.fn(),
      webViewBlockMessage: mockNetworkReady ? '' : '代理状态读取中。'
    };
    const stable = ReactModule.useRef(value);
    return mockStableBoundaries ? stable.current : value;
  }
}));

jest.mock('@/features/account/useAccountRuntime', () => ({
  useAccountRuntime: (
    options: Parameters<typeof import('@/features/account/useAccountRuntime').useAccountRuntime>[0]
  ) => {
    mockUseAccountRuntime(options);
    if (mockActualAccount)
      return jest
        .requireActual<typeof import('@/features/account/useAccountRuntime')>('@/features/account/useAccountRuntime')
        .useAccountRuntime(options);
    return {
      center: {
        linuxDoCredit: { open: jest.fn(), connectSilently: jest.fn(), busy: false },
        linuxDoLevel: {
          linuxDoLevelBusy: false,
          linuxDoLevelError: '',
          linuxDoLevelProfile: null,
          refreshLinuxDoLevel: jest.fn()
        },
        checkIn: {},
        nodeSeek: { busy: false, state: { kind: 'idle' }, checkIn: jest.fn(), observeBoard: jest.fn() },
        credentials: { credentialSummaries: [], pendingCredentialFillSite: null },
        handleAccountCenterCommand: jest.fn(),
        nodeImage: {
          key: {
            authorize: jest.fn(),
            busy: false,
            clear: jest.fn(),
            save: jest.fn(),
            saved: false
          }
        }
      },
      hosts: {
        closePanels: jest.fn(),
        closeTopmostSurface: jest.fn(),
        element: null,
        linuxDoVerificationVisible: false,
        requestNodeSeekVerification: jest.fn(),
        showLinuxDoVerification: mockShowLinuxDoVerification,
        requestYaohuoVerification: jest.fn(() => true),
        showYaohuoLogin: jest.fn(),
        surfaces: { linuxdo: false, linuxdoCredit: false, nodeseek: false, yaohuo: false }
      },
      read: {
        accountIdentityPending: false,
        accountSessionViewModels: { nodeseek: { isLoggedIn: false }, linuxdo: mockLinuxDoSession },
        forumSessionEpochs: mockForumSessionEpochs,
        getLinuxDoUserAgent: jest.fn(),
        getNodeSeekUserAgent: jest.fn(),
        notificationFetcher: mockNetworkFetcher,
        identityBarriers: {},
        readGateway: mockDiscourseReading ? { ...mockReadGateway, reading: mockDiscourseReading } : mockReadGateway,
        reconcileAccountStatus: jest.fn(),
        sessionsReady: mockSessionsReady,
        statusBusy: false
      },
      write: {
        ensureNodeImageApiKey: jest.fn(),
        ensureWritableSession: jest.fn(),
        isWritableSessionTicketCurrent: jest.fn(),
        reconcileWritableSession: jest.fn()
      }
    };
  }
}));

jest.mock('@/platform/update/useAppUpdateRuntime', () => ({
  useAppUpdateRuntime: (options: unknown) => {
    mockUseAppUpdateRuntime(options);
    return {
      appUpdateBusy: false,
      appUpdateInfo: null,
      downloadProgress: { getSnapshot: () => mockUpdateProgress }
    };
  }
}));

jest.mock('@/features/notifications/useNotificationsRuntime', () => ({
  useNotificationsRuntime: (
    options: Parameters<typeof import('@/features/notifications/useNotificationsRuntime').useNotificationsRuntime>[0]
  ) => {
    mockUseNotificationsRuntime(options);
    if (mockActualNotifications)
      return jest
        .requireActual<typeof import('@/features/notifications/useNotificationsRuntime')>(
          '@/features/notifications/useNotificationsRuntime'
        )
        .useNotificationsRuntime(options);
    return {
      identityKeys: {},
      activeSources: [],
      backgroundEnabled: false,
      onNavigationReady: mockNotificationNavigationReady,
      unreadTotal: 0
    };
  }
}));

jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual<typeof import('@/platform/network/managedCookies')>('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined)
}));

jest.mock('@/platform/notifications/notificationSystem', () =>
  jest.requireActual<typeof import('../notificationSystemMock')>('../notificationSystemMock').mockNotificationSystem()
);

jest.mock('expo-notifications', () => ({
  addNotificationResponseReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  clearLastNotificationResponse: jest.fn(() => undefined),
  getLastNotificationResponse: jest.fn(() => null)
}));

jest.mock('react-native-webview', () => require('../webViewMock').createWebViewMock({ testID: 'mock-webview' }));

jest.mock('@/app/useAppDiagnosticsRuntime', () => ({ useAppDiagnosticsRuntime: () => ({ metadata: {} }) }));
jest.mock('@/app/AppNavigator', () => ({ AppNavigator: jest.fn(() => null) }));
jest.mock('@/app/useAppBackHandler', () => ({ useAppBackHandler: jest.fn() }));
jest.mock('@/app/useContentSourceQueryCleanup', () => ({ useContentSourceQueryCleanup: jest.fn() }));

describe('app runtime startup', () => {
  beforeEach(() => {
    mockActualReader = false;
    mockActualAccount = false;
    mockActualNetwork = false;
    mockActualNotifications = false;
    mockStableBoundaries = false;
    mockUpdateProgress = null;
    mockNetworkReady = false;
    mockApplyNetworkProxy.mockReset().mockResolvedValue({ ok: true });
    mockNetworkFetcher.mockReset().mockRejectedValue(new Error('代理状态读取中。'));
    mockEnsureNetworkProxyReady.mockReset().mockImplementation(async () => {
      if (!mockNetworkReady) throw new Error('代理状态读取中。');
    });
    mockReaderData = undefined;
    mockReaderDataLoaded = true;
    mockSessionsReady = true;
    mockInitialForegroundReady = false;
    mockFeedContentReady = false;
    mockScreen = 'feed';
    mockDiscourseReading = undefined;
    mockOnFeedInitialContentReady.mockClear();
    mockHandleNavigationReady.mockClear();
    mockNotificationNavigationReady.mockClear();
    mockUseAccountRuntime.mockClear();
    mockShowLinuxDoVerification.mockClear();
    mockUseAppUpdateRuntime.mockClear();
    mockCommitReader.mockReset();
  });

  it('loads one emoji catalog only for linux.do cards with shortcodes and preserves search highlights', async () => {
    mockFeedContentReady = true;
    mockInitialForegroundReady = true;
    const title = '纪念一下 :bili_057: :unknown:';
    const read = mockReadGateway.getEmojiUrls.mockReset().mockImplementation(async () =>
      discourseEmojiUrlMapFromData(
        {
          'people_&_body': [{ name: '+1', tonable: true, url: '/images/emoji/twemoji/+1.png?v=16' }],
          objects: [{ name: 'key', url: '/images/emoji/twemoji/key.png?v=16' }],
          symbols: [{ name: 'top_arrow', url: '/images/emoji/twemoji/top_arrow.png?v=16' }],
          b站: [{ name: 'bili_057', url: 'https://cdn3.ldstatic.com/bili.png' }]
        },
        'https://linux.do'
      )
    );
    const routes = jest.spyOn(appRoutesModule, 'AppRoutes');
    const card = (topic: Topic, scene: 'list' | 'favorites' | 'history' = 'list') => {
      routes.mockImplementation(({ feedRouteRuntime }) => (
        <TopicListCard
          topic={topic}
          scene={scene}
          topicStateIndex={feedRouteRuntime.topicStateIndex}
          highlightQuery="纪念 bili"
          onOpenTopic={jest.fn()}
        />
      ));
    };
    try {
      card(createTestTopic('v2ex', '1', { title }));
      const app = await render(<AppComposition />, { wrapper: QueryTestWrapper });
      const showCard = async (id: string, title: string, scene?: 'favorites' | 'history') => {
        card(createTestTopic('linuxdo', id, { title }), scene);
        await app.rerender(<AppComposition />);
      };
      expect(app.getByText(/:bili_057:/)).toBeTruthy();
      await showCard('2', '普通标题 😂');
      expect(app.getByText('普通标题 😂')).toBeTruthy();
      const technical =
        '10:00:59 redis:key:value https://example.com:8080/a:top:b https://example.com/:top_arrow:/ ' +
        'https://[::1]/wiki/Foo_(bar)/:key:/ www.example.com/([([(/:key:/ ' +
        '配置:redis:key:问题 求助:redis:key: std::new::ok C++:new:中文 求助:如何解决:问题';
      await showCard('4', technical);
      expect(app.getByText(technical)).toBeTruthy();
      expect(read).not.toHaveBeenCalled();
      for (const scene of ['favorites', 'history'] as const) {
        await showCard('3', title, scene);
        expect(app.getByText(/:bili_057:/)).toBeTruthy();
      }
      expect(read).not.toHaveBeenCalled();
      expect(appQueryClient.getQueryState(forumQueryKeys.emojiUrls('linuxdo'))).toBeUndefined();
      await showCard('3371881', title);
      await waitFor(() =>
        expect(app.getByLabelText(':bili_057:')).toHaveProp(
          'source',
          expect.arrayContaining([expect.objectContaining({ uri: 'https://cdn3.ldstatic.com/bili.png' })])
        )
      );
      expect(app.queryByText(/:bili_057:/)).toBeNull();
      expect(app.getByText('纪念')).toHaveStyle({ fontWeight: '700' });
      expect(app.getByText(/:unknown:/)).toBeTruthy();
      expect(app.getByRole('button', { name: /纪念一下 :bili_057:/ })).toBeTruthy();
      await showCard('3', '再来一次 :bili_057::bili_057:');
      expect(app.getAllByLabelText(':bili_057:')).toHaveLength(2);
      await showCard('5', technical + ' :+1:t3:');
      expect(app.getByText(technical)).toBeTruthy();
      expect(app.getByLabelText(':+1:t3:')).toHaveProp(
        'source',
        expect.arrayContaining([
          expect.objectContaining({ uri: 'https://linux.do/images/emoji/twemoji/+1/3.png?v=16' })
        ])
      );
      for (const scene of ['favorites', 'history'] as const) {
        await showCard('3', title, scene);
        expect(app.getByLabelText(':bili_057:')).toBeTruthy();
      }
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      routes.mockRestore();
      read.mockReset();
    }
  });

  function enableOnly(source: Topic['source']) {
    mockReaderData = createEmptyReaderData();
    mockReaderData.settings.contentSources = mockReaderData.settings.contentSources.map((item) => ({
      ...item,
      enabled: item.source === source
    }));
  }

  async function withTopicCard(topic: Topic, verify: (app: Awaited<ReturnType<typeof render>>) => Promise<void>) {
    const routes = jest
      .spyOn(appRoutesModule, 'AppRoutes')
      .mockImplementation(({ feedRouteRuntime }) => (
        <TopicListCard topic={topic} topicStateIndex={feedRouteRuntime.topicStateIndex} onOpenTopic={jest.fn()} />
      ));
    try {
      await verify(await render(<AppComposition />, { wrapper: QueryTestWrapper }));
    } finally {
      routes.mockRestore();
    }
  }

  function renderAppWithRevision() {
    return renderHook((_props: { revision: number }) => useAppRuntime(), { initialProps: { revision: 0 } });
  }

  it('renders list title emojis after punctuation, time, and unrecognized shortcodes', async () => {
    const title = '求助:如何解决:bili_057: 10:00:bili_057: :unknown:bili_057:';
    const topic = createTestTopic('linuxdo', '6', { title });
    const key = forumQueryKeys.emojiUrls('linuxdo');
    appQueryClient.setQueryData(key, { bili_057: 'https://cdn3.ldstatic.com/bili.png' });
    await withTopicCard(topic, async (app) => {
      expect(app.getAllByLabelText(':bili_057:')).toHaveLength(3);
      expect(app.getByText(/求助:如何解决 10:00 :unknown/)).toBeTruthy();
    });
  });

  it('keeps technical identifiers and URL paths intact alongside real title emojis', async () => {
    const technical =
      '配置:foo::new_button: 配置:redis:key:问题 求助:redis:key: std::new_button::ok_button C++:new_button:中文 https://[::1]:8080/:key:/';
    const title =
      technical +
      ' English :piñata: 正常:SMILEY::key:相邻 (https://example.com):bili_057: [https://example.com]:bili_057:' +
      ' :unknown::bili_057: :key::unknown::bili_057:';
    const topic = createTestTopic('linuxdo', '8', { title });
    appQueryClient.setQueryData(forumQueryKeys.emojiUrls('linuxdo'), {
      key: 'https://linux.do/images/emoji/twemoji/key.png?v=16',
      new_button: 'https://linux.do/images/emoji/twemoji/new_button.png?v=16',
      smiley: 'https://linux.do/images/emoji/twemoji/smiley.png?v=16',
      piñata: 'https://linux.do/images/emoji/twemoji/pi%C3%B1ata.png?v=16',
      bili_057: 'https://cdn3.ldstatic.com/bili.png'
    });
    await withTopicCard(topic, async (app) => {
      expect(app.queryByLabelText(':new_button:')).toBeNull();
      expect(
        app.getByText(technical + ' English 正常相邻 (https://example.com) [https://example.com] :unknown: :unknown:')
      ).toBeTruthy();
      expect(app.getByLabelText(':piñata:')).toBeTruthy();
      expect(app.getByLabelText(':SMILEY:')).toBeTruthy();
      expect(app.getAllByLabelText(':key:')).toHaveLength(2);
      expect(app.getAllByLabelText(':bili_057:')).toHaveLength(4);
    });
  });

  it('keeps optional list emoji requests out of startup and local history and stops after a challenge', async () => {
    const key = forumQueryKeys.emojiUrls('linuxdo');
    const topic = createTestTopic('linuxdo', '7', { title: '纪念 :bili_057:' });
    const read = mockReadGateway.getEmojiUrls.mockReset().mockImplementation(async () => {
      throw Object.assign(new Error('验证'), { reason: 'cloudflare', kind: 'verification-required' });
    });
    try {
      await withTopicCard(topic, async (app) => {
        const showScreen = async (screen: 'library' | 'feed') => {
          mockScreen = screen;
          await app.rerender(<AppComposition />);
        };
        expect(app.getByText(topic.title)).toBeTruthy();
        expect(read).not.toHaveBeenCalled();
        mockFeedContentReady = true;
        mockInitialForegroundReady = true;
        await showScreen('library');
        expect(read).not.toHaveBeenCalled();
        await showScreen('feed');
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ source: 'linuxdo', background: true }));
        await waitFor(() => expect(appQueryClient.getQueryState(key)?.status).toBe('error'));
        await showScreen('library');
        await showScreen('feed');
        expect(read).toHaveBeenCalledTimes(1);
        expect(mockShowLinuxDoVerification).not.toHaveBeenCalled();
        await act(async () => {
          appQueryClient.setQueryData(key, { bili_057: 'https://cdn3.ldstatic.com/bili.png' });
        });
        await waitFor(() => expect(app.getByLabelText(':bili_057:')).toBeTruthy());
        await showScreen('library');
        expect(app.getByLabelText(':bili_057:')).toBeTruthy();
      });
    } finally {
      read.mockReset();
    }
  });

  it('resolves the deferred tabs and More destinations to their production routes', async () => {
    const navigator = jest.mocked(AppNavigator).mockClear();
    await render(<AppComposition />, { wrapper: QueryTestWrapper });
    const { loaders } = navigator.mock.calls.at(-1)![0];
    expect(loaders.more()).toBe(MoreRoute);
    expect(loaders.search()).toBe(SearchRoute);
    expect(loaders.notifications()).toBe(NotificationsRoute);
    expect(loaders.Library()).toBe(LibraryRoute);
    expect(loaders.ReadingSettings()).toBe(ReadingSettingsRoute);
    expect(loaders.NetworkSettings()).toBe(NetworkSettingsRoute);
    expect(loaders.NodeSeekCredits()).toBe(NodeSeekCreditsRoute);
    expect(loaders.LinuxDoCredit()).toBe(LinuxDoCreditRoute);
    expect(loaders.LinuxDoStore()).toBe(StoreRoute);
  });

  it('resumes the shared catalog on return and delivers changed categories to both lists in one update', async () => {
    enableOnly('v2ex');
    const key = forumQueryKeys.categories(queryPlan('v2ex', 'categories', 'public:fixture'));
    const category = { id: 'general', source: 'v2ex', name: '分类' };
    appQueryClient.setQueryData(key, { items: [category], errors: {} });
    const routes = jest.spyOn(appRoutesModule, 'AppRoutes').mockImplementation(() => <></>);
    type Lifecycle = typeof import('@/app/useAppLifecycleRuntime');
    const lifecycle = jest
      .spyOn(jest.requireMock<Lifecycle>('@/app/useAppLifecycleRuntime'), 'useAppLifecycleRuntime')
      .mockImplementation(jest.requireActual<Lifecycle>('@/app/useAppLifecycleRuntime').useAppLifecycleRuntime);
    const route = jest.spyOn(navigationRef, 'getCurrentRoute').mockReturnValue(undefined);
    try {
      await render(<AppComposition />, { wrapper: QueryTestWrapper });
      const current = () => routes.mock.calls.at(-1)?.[0];
      await waitFor(() => expect(current()?.feedRouteRuntime.catalogCategories).toEqual([category]));
      const catalog = () => appQueryClient.getQueryCache().find({ queryKey: key })?.isActive();
      await act(async () => current()!.feedRouteRuntime.onInitialContentReady());
      expect(catalog()).toBe(true);
      await act(async () => current()!.onScreenChange('topic', 'topic-1'));
      expect(catalog()).toBe(false);
      const before = mockUseAccountRuntime.mock.calls.length;
      const beforeRoutes = routes.mock.calls.length;
      await act(async () => current()!.onScreenChange('feed', 'feed-1'));
      expect(catalog()).toBe(true);
      expect(mockUseAccountRuntime).toHaveBeenCalledTimes(before);
      expect(routes).toHaveBeenCalledTimes(beforeRoutes);
      expect(current()?.searchRouteRuntime.catalogCategories).toEqual([category]);
      const updated = { ...category, name: '更新的分类' };
      await act(async () => {
        appQueryClient.setQueryData(key, { items: [updated], errors: {} });
      });
      await waitFor(() => expect(current()?.searchRouteRuntime.catalogCategories).toEqual([updated]));
      expect(current()?.feedRouteRuntime.catalogCategories).toEqual([updated]);
      expect(mockUseAccountRuntime).toHaveBeenCalledTimes(before);
      expect(routes).toHaveBeenCalledTimes(beforeRoutes + 1);

      await act(async () => current()!.onScreenChange('more', 'more-1'));
      expect(catalog()).toBe(false);
      expect(mockUseAccountRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ moreSectionActive: true }));
      await act(async () => current()!.onScreenChange('search', 'search-1'));
      expect(catalog()).toBe(true);
      expect(mockUseAccountRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ moreSectionActive: false }));
    } finally {
      route.mockRestore();
      lifecycle.mockRestore();
      routes.mockRestore();
    }
  });

  it('publishes the current source and session catalog in the first route render after a change', async () => {
    mockFeedContentReady = true;
    const originalEpochs = mockForumSessionEpochs;
    const nextEpochs = { ...originalEpochs, linuxdo: originalEpochs.linuxdo + 1 };
    const current = { id: 'public', source: 'v2ex' as const, name: '公共' };
    const first = { id: 'first', source: 'linuxdo' as const, name: '第一会话' };
    const next = { id: 'next', source: 'linuxdo' as const, name: '第二会话' };
    for (const [category, epochs] of [
      [current, originalEpochs],
      [first, originalEpochs],
      [next, nextEpochs]
    ] as const) {
      const key = forumQueryKeys.categories(
        queryPlan(
          category.source,
          'categories',
          'public:fixture',
          category.source === 'v2ex' ? 0 : epochs[category.source]
        )
      );
      appQueryClient.setQueryData(key, { items: [category], errors: {} });
    }
    function choose(source: 'v2ex' | 'linuxdo') {
      const data = createEmptyReaderData();
      data.settings.contentSources = data.settings.contentSources.map((item) => ({
        ...item,
        enabled: item.source === source
      }));
      mockReaderData = data;
    }
    const routes = jest.spyOn(appRoutesModule, 'AppRoutes').mockImplementation(() => <></>);
    try {
      choose('v2ex');
      const app = await render(<AppComposition />, { wrapper: QueryTestWrapper });
      const verify = (start: number, category: Category) => {
        const frames = routes.mock.calls.slice(start);
        expect(frames.length).toBeGreaterThan(0);
        for (const [frame] of frames) {
          expect(frame.feedRouteRuntime.catalogCategories).toEqual([category]);
          expect(frame.searchRouteRuntime.catalogCategories).toEqual([category]);
        }
      };
      verify(0, current);
      const beforeSource = routes.mock.calls.length;
      choose('linuxdo');
      await app.rerender(<AppComposition />);
      verify(beforeSource, first);
      const beforeAccount = routes.mock.calls.length;
      mockForumSessionEpochs = nextEpochs;
      await app.rerender(<AppComposition />);
      verify(beforeAccount, next);
    } finally {
      mockForumSessionEpochs = originalEpochs;
      routes.mockRestore();
    }
  });

  it('gives each reading route only its own data operations', async () => {
    mockStableBoundaries = true;
    mockActualAccount = true;
    mockActualReader = true;
    const state = createEmptyReaderState();
    state.settings.contentSources = state.settings.contentSources.map((entry) => ({ ...entry, enabled: false }));
    mockLoadReader.mockResolvedValue(state);
    const { result } = await renderAppWithRevision();
    await waitFor(() => expect(result.current.routes).not.toBeNull());
    const { feedRouteRuntime, searchRouteRuntime, userRouteRuntime, libraryRouteRuntime } = result.current.routes!;
    const feed = feedRouteRuntime.account.readGateway;
    const search = searchRouteRuntime.account.readGateway;
    const user = userRouteRuntime.account.readGateway;
    expect(feed.getFeed).toEqual(expect.any(Function));
    expect(search.searchTopics).toEqual(expect.any(Function));
    expect(user.getUserDetails).toEqual(expect.any(Function));
    expect(libraryRouteRuntime.readingGateway?.getReadingBatch).toEqual(expect.any(Function));
    expect(feed).not.toHaveProperty('searchTopics');
    expect(search).not.toHaveProperty('getUserDetails');
    expect(user).not.toHaveProperty('getFeed');
    expect(libraryRouteRuntime.readingGateway).not.toHaveProperty('getTopic');
    for (const gateway of [feed, search, user, libraryRouteRuntime.readingGateway])
      expect(gateway).not.toHaveProperty('getTopicEditContext');
  });

  it('preserves More account and utility inputs through real account runtime progress renders', async () => {
    mockStableBoundaries = true;
    mockActualAccount = true;
    mockActualReader = true;
    const state = createEmptyReaderState();
    state.settings.contentSources = state.settings.contentSources.map((entry) => ({ ...entry, enabled: false }));
    mockLoadReader.mockResolvedValue(state);
    const { result: app, rerender } = await renderAppWithRevision();
    await waitFor(() => expect(app.current.routes).not.toBeNull());
    const original = app.current.routes!.moreRouteRuntime;
    for (let percent = 10; percent <= 100; percent += 10) {
      mockUpdateProgress = formatAppUpdateDownloadProgress('2.0.0', percent, 100);
      await act(async () => rerender({ revision: percent }));
      const current = app.current.routes!.moreRouteRuntime;
      expect(current.update.downloadProgress.getSnapshot()?.percent).toBe(percent);
      expect(current.account).toBe(original.account);
      expect(current.proxy).toBe(original.proxy);
      expect(current.library).toBe(original.library);
    }
    await act(async () => {
      appQueryClient.setQueryData(
        accountQueryKeys.snapshot('linuxdo'),
        accountSessionSnapshotFromEvent(createAccountSessionSnapshot('linuxdo'), { type: 'login-expired' })
      );
    });
    await waitFor(() => expect(app.current.routes!.moreRouteRuntime.account).not.toBe(original.account));
    expect(app.current.routes!.moreRouteRuntime.account.read.sessions.linuxdo.status).toBe('expired');
  });

  it.each([
    ['linuxdo', 'notifications', '登录 linux.do'],
    ['nodeseek', 'notifications', '登录 NodeSeek'],
    ['yaohuo', 'notifications', '登录 妖火'],
    ['linuxdo', 'composer', '登录 linux.do'],
    ['nodeseek', 'composer', '登录 NodeSeek'],
    ['yaohuo', 'composer', '登录 妖火']
  ] as const)('opens the native %s login from %s', async (site, entry, title) => {
    mockActualAccount = true;
    mockActualNotifications = entry === 'notifications';
    mockInitialForegroundReady = true;
    mockNetworkReady = true;
    enableOnly(site);
    await AsyncStorage.setItem('account-session.migration.v1', '1');
    await saveAccountSessionSnapshot({ ...createAccountSessionSnapshot(site), identityTrust: 'none' });
    const storage = jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(null);
    let runtime!: ReturnType<typeof useAppRuntime>;
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    function Harness() {
      runtime = useAppRuntime();
      return (
        <>
          {entry === 'notifications' && runtime.routes ? (
            <NotificationRouteRuntimeProvider value={runtime.routes.notificationRouteRuntime}>
              <NavigationContainer>
                <NotificationsRoute
                  navigation={navigation as never}
                  route={{ key: 'notifications', name: 'notifications', params: { source: site } }}
                />
              </NavigationContainer>
            </NotificationRouteRuntimeProvider>
          ) : null}
          {runtime.accountHost}
        </>
      );
    }
    const view = await render(<Harness />, { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(runtime.routes).not.toBeNull());
      if (entry === 'notifications') {
        await fireEvent.press(await view.findByRole('button', { name: /^去登录 / }));
      } else {
        await actAndWait(() => runtime.routes!.topicComposerRouteRuntime.openAccount(site));
      }
      expect(await view.findByTestId('custom-login-account-input')).toBeTruthy();
      expect(view.getByText(title)).toBeTruthy();
      expect(view.queryByText('检测登录')).toBeNull();
    } finally {
      await view.unmount();
      storage.mockRestore();
      await AsyncStorage.removeItem(`account-session.v1.${site}`);
      await AsyncStorage.removeItem('account-session.migration.v1');
    }
  });

  it('loads foreground NodeSeek unread counts and notifications after native security responses recover in the shared browser', async () => {
    mockActualAccount = true;
    mockActualNotifications = true;
    mockNetworkReady = true;
    mockInitialForegroundReady = true;
    enableOnly('nodeseek');
    await AsyncStorage.setItem('account-session.migration.v1', '1');
    await saveAccountSessionSnapshot(checkedAccountSnapshot('nodeseek', testForumUser('nodeseek', '42', 'alice')));
    const userAgentRead = jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(null);
    const permissionChecks: ReturnType<typeof Promise.withResolvers<boolean>>[] = [];
    jest.mocked(notificationPermissionGranted).mockImplementation(() => {
      const check = Promise.withResolvers<boolean>();
      permissionChecks.push(check);
      return check.promise;
    });
    const nativeRequests: { url: string; response: ReturnType<typeof Promise.withResolvers<Response>> }[] = [];
    mockNetworkFetcher.mockImplementation((url) => {
      const response = Promise.withResolvers<Response>();
      nativeRequests.push({ url, response });
      return response.promise;
    });
    let runtime!: ReturnType<typeof useAppRuntime>;
    function Harness() {
      runtime = useAppRuntime();
      return runtime.accountHost;
    }
    const view = await act(async () => await render(<Harness />, { wrapper: QueryTestWrapper }));
    await act(async () => permissionChecks.forEach((check) => check.resolve(false)));
    const completeDocument = async (path: string, data: unknown) => {
      const url = `https://www.nodeseek.com${path}`;
      await waitFor(() => expect(nativeRequests.at(-1)?.url).toBe(url));
      await act(async () =>
        nativeRequests.at(-1)!.response.resolve(
          new Response('<html><title>NodeSeek | security check</title><body>Checking your browser</body></html>', {
            status: 403,
            headers: { 'content-type': 'text/html' }
          })
        )
      );
      await waitFor(() => expect(view.getByTestId('mock-webview').props.source.uri).toBe(url));
      const browser = view.getByTestId('mock-webview');
      const requestId = Number(
        /const requestId = (\d+);/.exec(browser.props.injectedJavaScriptBeforeContentLoaded)?.[1]
      );
      expect(Number.isSafeInteger(requestId) && requestId > 0).toBe(true);
      await fireEvent(
        browser,
        'message',
        webViewMessage(
          {
            type: 'nodeseek-browser-fetch',
            id: requestId,
            url: browser.props.source.uri,
            html: JSON.stringify(data)
          },
          browser.props.source.uri
        )
      );
    };
    try {
      await waitFor(() =>
        expect(mockNetworkFetcher).toHaveBeenCalledWith(
          'https://www.nodeseek.com/api/notification/unread-count',
          expect.anything()
        )
      );
      await completeDocument('/api/notification/unread-count', { atMe: 1, reply: 2, message: 0 });
      await waitFor(() => expect(runtime.routes!.moreBadgeState).toBe('messages'));
      const { pending: list } = await actStart(() =>
        runtime.routes!.notificationRouteRuntime.gateway.listPage('nodeseek', {
          categoryId: 'mentions',
          expectedIdentityKey: 'nodeseek:42'
        })
      );
      await completeDocument('/api/notification/at-me/list', {
        atList: [{ id: 13, post_id: 832584, commenter_id: 7, commenter_name: 'bob', post_title: 'Recovered mention' }],
        hasMore: false
      });
      await expect(list).resolves.toMatchObject({
        items: [{ id: 'at-me:row:13:832584:', remoteReadId: '13', title: 'Recovered mention', unread: true }],
        quality: 'complete'
      });
      expect(mockNetworkFetcher.mock.calls.map(([url]) => url)).toEqual([
        'https://www.nodeseek.com/api/notification/unread-count',
        'https://www.nodeseek.com/api/notification/at-me/list'
      ]);
      expect(view.queryByTestId('mock-webview')).toBeNull();
      const { pending: refresh } = await actStart(() => runtime.routes!.notificationRouteRuntime.refreshSnapshots());
      await completeDocument('/api/notification/unread-count', { atMe: 0, reply: 0, message: 0 });
      await actAndWait(() => refresh);
      await waitFor(() => expect(runtime.routes!.moreBadgeState).toBe('none'));
      const notificationFetcher = mockUseNotificationsRuntime.mock.calls.at(-1)![0].fetcher;
      for (const url of ['https://linux.do/notifications.json', 'https://yaohuo.me/bbs/receive.aspx']) {
        const original = new Response('original security response', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        });
        mockNetworkFetcher.mockResolvedValueOnce(original);
        expect(await notificationFetcher(url)).toBe(original);
      }
      const rejectedWrite = new Response('write rejected', {
        status: 403,
        headers: { 'cf-mitigated': 'challenge' }
      });
      mockNetworkFetcher.mockResolvedValueOnce(rejectedWrite);
      expect(await notificationFetcher('https://www.nodeseek.com/api/notification/mark-read', { method: 'POST' })).toBe(
        rejectedWrite
      );
      const callsBeforeStaleIdentity = mockNetworkFetcher.mock.calls.length;
      await expect(
        runtime.routes!.notificationRouteRuntime.gateway.listPage('nodeseek', {
          expectedIdentityKey: 'nodeseek:previous-account'
        })
      ).rejects.toThrow('账号状态已变化');
      expect(mockNetworkFetcher).toHaveBeenCalledTimes(callsBeforeStaleIdentity);
      expect(view.queryByTestId('mock-webview')).toBeNull();
    } finally {
      nativeRequests.forEach(({ response }) => response.resolve(new Response('', { status: 503 })));
      await act(async () => {
        await view.unmount();
        permissionChecks.forEach((check) => check.resolve(false));
        await Promise.allSettled(permissionChecks.map((check) => check.promise));
      });
      jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
      userAgentRead.mockRestore();
      await AsyncStorage.removeItem('account-session.v1.nodeseek');
      await AsyncStorage.removeItem('account-session.migration.v1');
    }
  });

  it.each(['visit', 'topic-summary'] as const)(
    'keeps reading page inputs stable when %s only updates stored history metadata',
    async (type) => {
      mockActualReader = true;
      const state = createEmptyReaderState();
      state.history = { 'nodeseek:1': true };
      state.counts.history = 1;
      mockLoadReader.mockResolvedValue(state);
      const saved = Promise.withResolvers<ReaderChange>();
      mockCommitReader.mockReturnValueOnce(saved.promise);
      const { result: app } = await renderHook(() => useAppRuntime());
      await waitFor(() => expect(app.current.routes).not.toBeNull());
      const views = () => {
        const routes = app.current.routes!;
        return [
          routes.feedRouteRuntime.reader.data,
          routes.topicRouteRuntime.reader.data,
          routes.userRouteRuntime.reader.data
        ];
      };
      const before = views();
      const libraryState = app.current.routes!.libraryRouteRuntime.reader.data;
      const historyCacheKey = ['reader-library', 'history', 'nodeseek', 'all', 'all'];
      appQueryClient.setQueryData(historyCacheKey, { pages: [], pageParams: [] });
      const topic = createTestTopic('nodeseek', '1', { title: 'Already read', createdAt: '2026-01-01T00:00:00Z' });
      const command: ReaderCommand = type === 'visit' ? { type, topic, at: '2026-09-30T00:00:00Z' } : { type, topic };
      await act(async () => app.current.routes!.topicRouteRuntime.reader.commit(command));
      expect(mockCommitReader).toHaveBeenCalledWith(command);
      expect(views().map((view, index) => view === before[index])).toEqual([true, true, true]);
      await act(async () =>
        saved.resolve({
          membership: [{ collection: 'history', key: 'nodeseek:1', present: true }],
          counts: { history: 1 },
          changed: ['history']
        })
      );
      expect(app.current.routes!.libraryRouteRuntime.reader.data).toBe(libraryState);
      expect(appQueryClient.getQueryState(historyCacheKey)?.isInvalidated).toBe(true);
      expect(app.current.routes!.topicRouteRuntime.reader.dataRef.current).toBe(
        app.current.routes!.libraryRouteRuntime.reader.data
      );
      expect(views().map((view, index) => view === before[index])).toEqual([true, true, true]);
      mockCommitReader.mockResolvedValueOnce({
        membership: [{ collection: 'history', key: 'nodeseek:2', present: true }],
        counts: { history: 2 },
        changed: ['history']
      });
      await act(async () => {
        app.current.routes!.topicRouteRuntime.reader.commit({
          type: 'visit',
          topic: { ...topic, id: '2', url: 'https://www.nodeseek.com/post-2-1' },
          at: '2026-09-30T00:01:00Z'
        });
      });
      for (const view of views()) {
        expect(view.history).toEqual({ 'nodeseek:1': true, 'nodeseek:2': true });
        expect(view).not.toBe(before[0]);
      }
      expect(app.current.routes!.libraryRouteRuntime.reader.data.counts.history).toBe(2);
    }
  );

  it('keeps background card inputs and commits stable for reading anchors and floors, then updates visited and new replies', async () => {
    mockStableBoundaries = true;
    mockActualReader = true;
    const reader = createEmptyReaderState();
    reader.settings.contentSources = reader.settings.contentSources.map((entry) => ({ ...entry, enabled: false }));
    mockLoadReader.mockResolvedValue(reader);
    const scope = 'linuxdo:background-reading-oracle';
    const key = discourseReadingQueryKey(scope);
    const send = jest.fn(async () => undefined);
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient: appQueryClient,
      scope: () => scope,
      send
    });
    mockDiscourseReading = reading;
    const initial: DiscourseReadingState = {
      '482293': {
        server: { topicId: '482293', highestPostNumber: 500, lastReadPostNumber: 500 },
        visited: true,
        highestKnown: 500,
        localVersion: 0,
        requestSequence: 1,
        readPosts: { 500: true },
        anchor: { floor: 500, rowKey: 'reply:500', offset: 0 }
      },
      '482294': {
        server: { topicId: '482294', highestPostNumber: 1, lastReadPostNumber: 0 },
        visited: false,
        highestKnown: 0,
        localVersion: 0,
        requestSequence: 1,
        readPosts: {}
      }
    };
    appQueryClient.setQueryData(key, initial);
    const topics: Topic[] = ['482293', '482294'].map((id) =>
      createTestTopic('linuxdo', id, {
        title: 'Reading ' + id,
        url: 'https://linux.do/t/topic/' + id,
        createdAt: '2026-10-17T00:00:00Z'
      })
    );
    const feedCommits = jest.fn<React.ProfilerOnRenderCallback>();
    const searchCommits = jest.fn<React.ProfilerOnRenderCallback>();
    const openTopic = () => undefined;
    const catalogCategories: Category[] = [];
    type Routes = NonNullable<ReturnType<typeof useAppRuntime>['routes']>;
    const cards = (
      runtime: Routes['feedRouteRuntime' | 'searchRouteRuntime'],
      id: string,
      onCommit: React.ProfilerOnRenderCallback
    ) => (
      <React.Profiler id={id} onRender={onCommit}>
        <View testID={id}>
          {topics.map((topic) => (
            <TopicListCard
              key={topic.id}
              topic={topic}
              topicStateIndex={runtime.topicStateIndex}
              onOpenTopic={openTopic}
            />
          ))}
        </View>
      </React.Profiler>
    );
    const BackgroundFeedCards = React.memo(function BackgroundFeedCards({
      runtime
    }: {
      runtime: Routes['feedRouteRuntime'];
    }) {
      useFeedController({
        active: false,
        enabledSources: runtime.enabledSources,
        catalogCategories,
        accountSurfaceActive: false,
        notify: runtime.notify,
        readerData: runtime.reader.data,
        readerDataLoaded: runtime.reader.loaded,
        showLinuxDoVerification: runtime.account.showLinuxDoVerification,
        showNodeSeekVerification: (message) =>
          runtime.account.requestNodeSeekVerification(message || 'NodeSeek 需要完成 Cloudflare 验证'),
        requestYaohuoVerification: runtime.account.requestYaohuoVerification,
        showYaohuoLogin: runtime.account.showYaohuoLogin,
        readGateway: runtime.account.readGateway
      });
      return cards(runtime, 'background-feed', feedCommits);
    });
    const BackgroundSearchCards = React.memo(function BackgroundSearchCards({
      runtime
    }: {
      runtime: Routes['searchRouteRuntime'];
    }) {
      return cards(runtime, 'background-search', searchCommits);
    });
    let runtime!: ReturnType<typeof useAppRuntime>;
    function Harness() {
      runtime = useAppRuntime();
      return runtime.routes ? (
        <>
          <BackgroundFeedCards runtime={runtime.routes.feedRouteRuntime} />
          <BackgroundSearchCards runtime={runtime.routes.searchRouteRuntime} />
        </>
      ) : null;
    }
    const inputs = () => {
      const routes = runtime.routes!;
      return [routes.feedRouteRuntime, routes.searchRouteRuntime] as const;
    };
    const update = async (change: (previous: DiscourseReadingState) => DiscourseReadingState) => {
      await act(async () => {
        appQueryClient.setQueryData<DiscourseReadingState>(key, (previous) => change(previous!));
      });
    };
    notifyManager.setScheduler((callback) => callback());
    let view: Awaited<ReturnType<typeof render>> | undefined;
    try {
      view = await render(<Harness />, { wrapper: QueryTestWrapper });
      await waitFor(() => expect(runtime.routes).not.toBeNull());
      expect(feedCommits).toHaveBeenCalled();
      expect(searchCommits).toHaveBeenCalled();
      const before = inputs();
      const firstCard = selectTopicListItemState(before[0].topicStateIndex, topics[0]!);
      const secondCard = selectTopicListItemState(before[0].topicStateIndex, topics[1]!);
      expect(firstCard.getSnapshot().read).toBe(true);
      expect(secondCard.getSnapshot().read).toBe(false);
      const commitsBefore = [feedCommits.mock.calls.length, searchCommits.mock.calls.length] as const;
      const initialEntry = reading.state()['482293'];
      await update((previous) => ({
        ...previous,
        '482293': { ...previous['482293'], anchor: { floor: 501, rowKey: 'reply:501', offset: 12 } }
      }));
      expect(reading.state()['482293']).not.toBe(initialEntry);
      expect(reading.state()['482293'].anchor).toEqual({ floor: 501, rowKey: 'reply:501', offset: 12 });
      expect(inputs().map((input, index) => input === before[index])).toEqual([true, true]);
      expect([feedCommits.mock.calls.length, searchCommits.mock.calls.length]).toEqual(commitsBefore);
      const entryBeforeFloor = reading.state()['482293'];
      await update((previous) => ({
        ...previous,
        '482293': {
          ...previous['482293'],
          highestKnown: 501,
          localVersion: 1,
          readPosts: { ...previous['482293'].readPosts, 501: true }
        }
      }));
      expect(reading.state()['482293'].readPosts).not.toBe(entryBeforeFloor.readPosts);
      expect(reading.state()['482293'].readPosts[501]).toBe(true);
      expect(inputs().map((input, index) => input === before[index])).toEqual([true, true]);
      expect([feedCommits.mock.calls.length, searchCommits.mock.calls.length]).toEqual(commitsBefore);
      await update((previous) => ({
        ...previous,
        '482294': { ...previous['482294'], visited: true, localVersion: 1 }
      }));
      expect(
        inputs().map((input) => selectTopicListItemState(input.topicStateIndex, topics[1]!).getSnapshot().read)
      ).toEqual([true, true]);
      expect(inputs().map((input, index) => input.topicStateIndex === before[index]!.topicStateIndex)).toEqual([
        true,
        true
      ]);
      expect(feedCommits.mock.calls.length).toBeGreaterThan(commitsBefore[0]);
      expect(searchCommits.mock.calls.length).toBeGreaterThan(commitsBefore[1]);
      const commitsAfterVisit = [feedCommits.mock.calls.length, searchCommits.mock.calls.length] as const;
      await update((previous) => ({
        ...previous,
        '482293': { ...previous['482293'], server: { ...previous['482293'].server, highestPostNumber: 502 } }
      }));
      expect(
        inputs().map((input) => selectTopicListItemState(input.topicStateIndex, topics[0]!).getSnapshot().hasNewReplies)
      ).toEqual([true, true]);
      expect(feedCommits.mock.calls.length).toBeGreaterThan(commitsAfterVisit[0]);
      expect(searchCommits.mock.calls.length).toBeGreaterThan(commitsAfterVisit[1]);
      expect(within(view.getByTestId('background-feed')).getByText('有新回复')).toBeTruthy();
      expect(within(view.getByTestId('background-search')).getByText('有新回复')).toBeTruthy();
      expect(send).not.toHaveBeenCalled();
    } finally {
      await view?.unmount();
      reading.dispose();
      mockDiscourseReading = undefined;
      notifyManager.setScheduler(defaultScheduler);
    }
  });

  it('forwards the exact create-topic read recovery to the existing linux.do verification host', async () => {
    const { result: app } = await renderHook(() => useAppRuntime());
    const recovery: ReadRecovery = {
      queryKey: ['create-topic', 'tags'],
      isCurrent: () => true,
      resume: async () => 'completed',
      cancel: jest.fn()
    };
    expect(
      await app.current.routes!.topicComposerRouteRuntime.openAccount('linuxdo', '读取标签需要验证', recovery)
    ).toBe(true);
    expect(mockShowLinuxDoVerification).toHaveBeenCalledWith('读取标签需要验证', recovery);
  });

  it('settles local routes without trusting fallback settings, then enables only restored sources', async () => {
    mockActualReader = true;
    mockLoadReader.mockRejectedValue(new Error('unreadable database'));
    const empty = createEmptyReaderState();
    mockReadGateway.getFeed.mockClear();
    mockReadGateway.getCategories.mockClear();
    const hook = await renderHook(() => {
      const app = useAppRuntime();
      const feed = app.routes?.feedRouteRuntime;
      useFeedController({
        active: true,
        enabledSources: feed?.enabledSources || [],
        readerData: feed?.reader.data || empty,
        readerDataLoaded: feed?.reader.loaded || false,
        catalogCategories: [],
        accountSurfaceActive: false,
        notify: mockNotify,
        showLinuxDoVerification: mockNotify,
        showNodeSeekVerification: mockNotify,
        requestYaohuoVerification: mockNotify,
        showYaohuoLogin: mockNotify,
        readGateway: mockReadGateway as unknown as ReadGateway
      });
      return app;
    });
    await waitFor(() => expect(hook.result.current.routes).not.toBeNull());
    const routes = hook.result.current.routes!;
    expect(routes.moreRouteRuntime.reader.status).toBe('recovery');
    for (const runtime of [
      routes.feedRouteRuntime,
      routes.searchRouteRuntime,
      routes.topicRouteRuntime,
      routes.userRouteRuntime,
      routes.libraryRouteRuntime
    ]) {
      expect(runtime.enabledSources).toEqual([]);
    }
    expect(mockUseAccountRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({ readerDataLoaded: true, hasCommittedSourceSettings: false, visibleContentSources: [] })
    );
    expect(mockUseNotificationsRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hasCommittedSourceSettings: false,
        visibleNotificationSources: [],
        persistedNotificationAccess: expect.objectContaining({ enabled: [] })
      })
    );
    expect(hook.result.current.forumCatalog).toEqual(expect.objectContaining({ ready: false, enabledFeedSources: [] }));
    mockImportReader.mockRejectedValueOnce(new Error('bad backup'));
    await actAndWait(() => expect(routes.moreRouteRuntime.reader.importBackup('bad')).rejects.toThrow('bad backup'));
    expect(hook.result.current.routes!.feedRouteRuntime.enabledSources).toEqual([]);
    expectNoCalls({ getFeed: mockReadGateway.getFeed, getCategories: mockReadGateway.getCategories });
    const restored = createEmptyReaderState();
    restored.settings.contentSources = restored.settings.contentSources.map((entry) => ({
      ...entry,
      enabled: entry.source === 'nodeseek'
    }));
    mockImportReader.mockResolvedValueOnce(restored);
    await actAndWait(() => routes.moreRouteRuntime.reader.importBackup('backup'));
    expect(hook.result.current.routes!.moreRouteRuntime.reader.status).toBe('ready');
    expect(hook.result.current.routes!.feedRouteRuntime.enabledSources).toEqual(['nodeseek']);
    expect(mockUseNotificationsRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hasCommittedSourceSettings: true,
        visibleNotificationSources: ['nodeseek'],
        persistedNotificationAccess: expect.objectContaining({ enabled: ['nodeseek'] })
      })
    );
    await waitFor(() => expect(mockReadGateway.getFeed).toHaveBeenCalled());
  });

  it('trusts the successfully loaded defaults on first install', async () => {
    mockActualReader = true;
    mockLoadReader.mockResolvedValueOnce(createEmptyReaderState());
    const { result: app } = await renderHook(() => useAppRuntime());
    await waitFor(() => expect(app.current.routes).not.toBeNull());
    expect(app.current.routes!.moreRouteRuntime.reader.status).toBe('ready');
    expect(app.current.routes!.feedRouteRuntime.enabledSources).toEqual(['v2ex', 'linuxdo', 'nodeseek', 'yaohuo']);
  });

  it('keeps More source changes separate from the committed notification settings until SQLite settles', async () => {
    mockActualReader = true;
    const initial = createEmptyReaderState();
    mockLoadReader.mockResolvedValueOnce(initial);
    const write = Promise.withResolvers<ReaderChange>();
    mockCommitReader.mockReturnValueOnce(write.promise);
    const { result: app } = await renderHook(() => useAppRuntime());
    await waitFor(() => expect(app.current.routes?.moreRouteRuntime.reader.status).toBe('ready'));
    const command: ReaderCommand = {
      type: 'settings',
      patch: { kind: 'set-source-enabled', source: 'nodeseek', enabled: false }
    };
    await act(async () => app.current.routes!.moreRouteRuntime.reader.updateSettings(command.patch));
    expect(mockCommitReader).toHaveBeenCalledWith(command);
    const pending = mockUseNotificationsRuntime.mock.calls.at(-1)![0];
    expect(pending.visibleNotificationSources).not.toContain('nodeseek');
    expect(pending.persistedNotificationAccess?.enabled).toContain('nodeseek');
    const settings = app.current.routes!.moreRouteRuntime.reader.settings;
    await act(async () => write.resolve({ membership: [], counts: {}, changed: [], settings }));
    const committed = mockUseNotificationsRuntime.mock.calls.at(-1)![0].persistedNotificationAccess;
    expect(committed?.enabled).not.toContain('nodeseek');
    expect(committed?.disableCounts.nodeseek).toBe(1);
  });

  it('exposes local routes while keeping WebViews blocked during proxy load', async () => {
    const { result: app } = await renderHook(() => useAppRuntime());

    expect(app.current.routes).not.toBeNull();
    expect(app.current.routes?.libraryRouteRuntime).toBeDefined();
    expect(app.current.routes?.moreRouteRuntime).toBeDefined();
    expect(app.current.routes?.userRouteRuntime.nodeSeekMessaging).toEqual({
      identityKey: undefined,
      available: false
    });
    expect(mockUseAccountRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ webViewBlockMessage: '代理状态读取中。' })
    );
  });

  it('keeps the navigation ready callback stable and preserves callback order', async () => {
    const { result: app, rerender } = await renderAppWithRevision();
    const onReady = app.current.routes!.onReady;

    await act(async () => rerender({ revision: 1 }));

    expect(app.current.routes!.onReady).toBe(onReady);
    onReady();
    expectCalledOnce({ mockNotificationNavigationReady, mockHandleNavigationReady });
    expect(mockNotificationNavigationReady.mock.invocationCallOrder[0]).toBeLessThan(
      mockHandleNavigationReady.mock.invocationCallOrder[0]!
    );
  });

  it('shares one Reader index and ignores unrelated ReaderData changes', async () => {
    mockReaderData = undefined;
    const { result: app, rerender } = await renderAppWithRevision();
    const routes = app.current.routes!;
    const feedIndex = routes.feedRouteRuntime.topicStateIndex;
    const readerView = routes.feedRouteRuntime.reader.data;

    expect(feedIndex).toBeDefined();
    expect(routes.searchRouteRuntime).not.toHaveProperty('readerData');
    expect(routes.topicRouteRuntime.reader.data).toBe(readerView);
    expect(routes.userRouteRuntime.reader.data).toBe(readerView);
    expect(routes.searchRouteRuntime.topicStateIndex).toBe(feedIndex);
    expect(routes.libraryRouteRuntime.topicStateIndex).toBe(feedIndex);
    expect(routes.userRouteRuntime.topicStateIndex).toBe(feedIndex);

    mockReaderData = { ...mockReaderData!, followedUsers: { ...mockReaderData!.followedUsers } };
    await act(async () => rerender({ revision: 1 }));
    expect(app.current.routes!.userRouteRuntime.reader.data.followedUsers).toBe(mockReaderData.followedUsers);
    expect(app.current.routes!.searchRouteRuntime.topicStateIndex).toBe(feedIndex);
    expect(app.current.routes!.feedRouteRuntime.topicStateIndex).toBe(feedIndex);

    mockReaderData = { ...mockReaderData!, favorites: { ...mockReaderData!.favorites } };
    await act(async () => rerender({ revision: 2 }));
    expect(app.current.routes!.topicRouteRuntime.reader.data.favorites).toBe(mockReaderData.favorites);
    expect(app.current.routes!.feedRouteRuntime.topicStateIndex).toBe(feedIndex);
    mockReaderData = { ...mockReaderData!, settings: { ...mockReaderData!.settings, theme: 'dark' } };
    await act(async () => rerender({ revision: 3 }));
    expect(app.current.routes!.topicRouteRuntime.reader.data.settings.theme).toBe('dark');
  });

  it('ignores a navigator ready callback after the startup host has unmounted', async () => {
    const deliver = jest.fn<() => void>();
    const hook = await renderNativeHook(() => useAppStartupRuntime(deliver));
    const { onReady } = hook.result.current;
    await hook.unmount();

    onReady();

    expect(deliver).not.toHaveBeenCalled();
  });

  it('delivers the pending navigation only once when ready is reported during delivery', async () => {
    let onReady: () => void;
    const deliver = jest.fn<() => void>();
    deliver.mockImplementationOnce(() => onReady());
    const hook = await renderNativeHook(() => useAppStartupRuntime(deliver, () => 'feed'));
    onReady = hook.result.current.onReady;

    await act(async () => onReady());

    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('waits for the deep link destination across a Strict Mode effect restart', async () => {
    let visibleRoute = 'feed';
    const deliver = jest.fn(() => {
      visibleRoute = 'topic';
    });
    const phases: StartupPhase[] = [];
    let reportLayout!: (route: string) => void;
    function Harness() {
      const { onLayout, onReady } = useAppStartupRuntime(deliver, () => visibleRoute);
      React.useEffect(() => {
        reportLayout = onLayout;
        onLayout('feed');
        onReady();
      }, [onLayout, onReady]);
      return null;
    }
    const renderer = createRoot({ isStrictMode: true });
    setStartupTimingRecorder((phase) => phases.push(phase));
    try {
      await act(() => renderer.render(<Harness />));
      expect(phases.filter((phase) => phase === 'react-mounted')).toHaveLength(2);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(phases).not.toContain('page-ready');
      await act(async () => reportLayout('topic'));
      await act(async () => reportLayout('topic'));
      expect(phases.filter((phase) => phase === 'page-ready')).toHaveLength(1);
    } finally {
      await act(() => renderer.unmount());
      setStartupTimingRecorder(undefined);
    }
  });

  it.each(['feed-first', 'catalog-first'])(
    'settles only after Feed and Categories reach terminal state: %s',
    async (order) => {
      const hook = await renderHook(useInitialForegroundRuntime);

      expect(hook.result.current.initialForegroundReady).toBe(false);
      expect(hook.result.current.feedContentReady).toBe(false);
      const first =
        order === 'feed-first'
          ? hook.result.current.onFeedInitialContentReady
          : () => hook.result.current.onCatalogSettled(true);
      const second =
        order === 'feed-first'
          ? () => hook.result.current.onCatalogSettled(true)
          : hook.result.current.onFeedInitialContentReady;
      await act(async () => first());
      await act(async () => first());
      expect(hook.result.current.initialForegroundReady).toBe(false);
      expect(hook.result.current.feedContentReady).toBe(order === 'feed-first');
      await act(async () => second());
      expect(hook.result.current.initialForegroundReady).toBe(true);
      await act(async () => hook.result.current.onCatalogSettled(false));
      expect(hook.result.current.initialForegroundReady).toBe(true);
    }
  );

  it('starts background work on a ready deep link and keeps it ready on return', async () => {
    const hook = await renderHook(useInitialForegroundRuntime);
    await act(async () => hook.result.current.onDestinationReady('search'));
    expect(hook.result.current.initialForegroundReady).toBe(false);
    await act(async () => hook.result.current.onDestinationReady('topic'));
    expect(hook.result.current).toMatchObject({ feedContentReady: false, initialForegroundReady: true });
    await act(async () => hook.result.current.onDestinationReady('feed'));
    expect(hook.result.current.initialForegroundReady).toBe(true);
  });

  it('ignores the empty catalog projection before ReaderData is loaded', async () => {
    mockReaderDataLoaded = false;
    const { result: app, rerender } = await renderAppWithRevision();

    expect(app.current.forumCatalog).toEqual(expect.objectContaining({ ready: false, onSettled: undefined }));

    mockReaderDataLoaded = true;
    await act(async () => rerender({ revision: 1 }));
    expect(app.current.forumCatalog).toEqual(expect.objectContaining({ ready: true, onSettled: expect.any(Function) }));
  });

  it('starts foreground transport immediately and background work after first Feed content', async () => {
    const { result: app, rerender } = await renderAppWithRevision();

    expect(app.current.forumCatalog).toEqual(expect.objectContaining({ ready: true, feedContentReady: false }));
    expect(app.current.forumCatalog).toEqual(expect.objectContaining({ readGateway: mockReadGateway }));
    expect(mockUseAccountRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ readerDataLoaded: true }));
    expect(mockUseAppUpdateRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ autoCheck: false }));
    const feedGateway = app.current.routes!.feedRouteRuntime.account.readGateway;
    expect(feedGateway.getFeed).toBe(mockReadGateway.getFeed);
    expect(feedGateway.getReadPlan).toBe(mockReadGateway.getReadPlan);
    const topicGateway = app.current.routes!.topicRouteRuntime.account.readGateway;
    expect(topicGateway.getTopic).toBe(mockReadGateway.getTopic);
    expect(topicGateway.getReadPlan).toBe(mockReadGateway.getReadPlan);
    expect(topicGateway).not.toHaveProperty('getFeed');
    expect(topicGateway).not.toHaveProperty('getUserDetails');
    expect(app.current.routes!.notificationRouteRuntime).not.toHaveProperty('onNavigationReady');
    expect(app.current.routes!.notificationRouteRuntime).not.toHaveProperty('unreadTotal');
    expect(app.current.routes!.topicRouteRuntime.account.sessionEpochs).toBe(mockForumSessionEpochs);

    await act(async () =>
      (
        app.current.routes!.feedRouteRuntime as unknown as {
          onInitialContentReady?: () => void;
        }
      ).onInitialContentReady?.()
    );
    await act(async () => rerender({ revision: 1 }));
    expect(app.current.forumCatalog).toEqual(expect.objectContaining({ feedContentReady: true }));
    expect(app.current.routes!.feedRouteRuntime.account.readGateway).toBe(feedGateway);
    expect(app.current.routes!.topicRouteRuntime.account.readGateway).toBe(topicGateway);
    expect(mockUseAccountRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ readerDataLoaded: true }));
    expect(mockUseAppUpdateRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ autoCheck: true }));
  });

  it('keeps the initial aggregate feed budget after shared network preparation through the real account gateway', async () => {
    jest.useFakeTimers();
    mockActualAccount = true;
    mockActualNetwork = true;
    const secureStoreRead = jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(null);
    enableOnly('v2ex');
    const { promise: preparation, resolve: releasePreparation } = Promise.withResolvers<void>();
    mockApplyNetworkProxy.mockReturnValue(preparation);
    mockNetworkFetcher.mockImplementation(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 4_000));
      return new Response(
        '<div class="cell item"><a class="topic-link" href="/t/901#reply0">Fresh topic</a><a class="node" href="/go/create">Create</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:00:00 +08:00"></span></div>'
      );
    });
    const { result: app, unmount } = await renderHook(() => useAppRuntime());
    let pending: ReturnType<ReadGateway['getFeed']> | undefined;
    let settled = false;
    try {
      await waitFor(() => expect(app.current.routes).not.toBeNull());
      await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1));
      await act(async () => {
        pending = app.current.routes!.feedRouteRuntime.account.readGateway.getFeed({ source: 'all', limit: 1 });
        void pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          }
        );
        await jest.advanceTimersByTimeAsync(4_999);
      });
      expect(settled).toBe(false);
      expect(mockNetworkFetcher).not.toHaveBeenCalled();
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(settled).toBe(false);
      expect(mockNetworkFetcher).not.toHaveBeenCalled();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2_400);
        releasePreparation();
        await jest.advanceTimersByTimeAsync(4_000);
      });
      await expect(pending).resolves.toMatchObject({
        errors: {},
        items: [expect.objectContaining({ source: 'v2ex', id: '901', title: 'Fresh topic' })]
      });
      expect(mockNetworkFetcher).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        releasePreparation();
        await jest.advanceTimersByTimeAsync(5_000);
        await pending;
      });
      await unmount();
      secureStoreRead.mockRestore();
      jest.useRealTimers();
    }
  });

  it('loads remote Search categories before Feed is painted and defers them on a cold Feed', async () => {
    enableOnly('v2ex');
    const read = mockReadGateway.getCategories.mockClear();
    const routes = jest.spyOn(appRoutesModule, 'AppRoutes').mockImplementation(() => <></>);
    try {
      const app = await render(<AppComposition />, { wrapper: QueryTestWrapper });
      expect(read).toHaveBeenCalledTimes(0);
      mockScreen = 'search';
      await app.rerender(<AppComposition />);
      await waitFor(() =>
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ source: 'v2ex' }), expect.anything())
      );
      expect(mockUseAppUpdateRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ autoCheck: false }));
    } finally {
      routes.mockRestore();
    }
  });

  it('withholds routes and remote queries until local account sessions are restored', async () => {
    mockSessionsReady = false;
    const { result: app, rerender } = await renderAppWithRevision();

    expect(mockUseAccountRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ readerDataLoaded: true }));
    expect(app.current.forumCatalog).toEqual(expect.objectContaining({ ready: false }));
    expect(app.current.routes).toBeNull();

    mockSessionsReady = true;
    await act(async () => rerender({ revision: 1 }));

    expect(app.current.forumCatalog).toEqual(expect.objectContaining({ ready: true }));
    expect(app.current.routes).not.toBeNull();
  });
});
