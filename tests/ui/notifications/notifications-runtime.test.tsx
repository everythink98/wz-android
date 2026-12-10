import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { projectTestAccountSessions } from '../../helpers/accountSessions';
import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react-native';
import { createRoot } from 'test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as Notifications from 'expo-notifications';
import { ToastAndroid } from 'react-native';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import {
  accountSessionSnapshotFromEvent,
  createAccountSessionSnapshot,
  createSiteSessionStates
} from '@/domain/session/siteSessionState';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import {
  useNotificationsRuntime,
  type NotificationOperationOutcome
} from '@/features/notifications/useNotificationsRuntime';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import * as sourceLifecycle from '@/platform/notifications/notificationSourceLifecycle';
import {
  clearNotificationSourceForContentDisable,
  defaultNotificationState,
  loadNotificationState,
  markAndroidNotificationPermissionRequestStarted,
  NOTIFICATION_STORAGE_KEY,
  readNotificationDeliveryScope,
  recordNotificationDelivery,
  recordNotificationSnapshot,
  resetNotificationSourceIdentity,
  setGlobalNotificationIntent,
  setSourceNotificationIntent
} from '@/platform/notifications/notificationStore';
import { accountQueryKeys, appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import type { ForumNotification } from '@/domain/notifications/models';
import type { Fetcher } from '@/platform/network/request';
import { render, fireEvent } from '../render';
import {
  dismissSourceNotification,
  dismissSourceNotificationExact,
  ensureMessageNotificationChannel,
  notificationPermissionGranted,
  presentSourceNotification,
  requestNotificationPermission,
  reconcileSourceNotificationSlots,
  syncNotificationBackgroundRegistration
} from '@/platform/notifications/notificationSystem';
import { runNotificationBackgroundWorker } from '@/platform/notifications/notificationWorker';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { useReaderRuntime } from '@/app/useReaderRuntime';
import {
  createEmptyReaderState,
  readerCommandChange,
  type ReaderChange,
  type ReaderState
} from '@/domain/reader/readerRecordState';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 })
}));
jest.mock('react-native-webview', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return {
    WebView: ReactModule.forwardRef(function MockWebView(props: Record<string, unknown>, ref) {
      ReactModule.useImperativeHandle(ref, () => ({ stopLoading: jest.fn(), injectJavaScript: jest.fn() }), []);
      return ReactModule.createElement(View, { ...props, testID: 'notification-login-webview' });
    })
  };
});
jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  readManagedCookieHeader: jest.fn(async (url: string) => ({
    status: 'ok',
    header: url.startsWith('https://linux.do/') ? '_t=fixture-auth; _rt=fixture-runtime' : 'test-session=fixture'
  }))
}));

const mockLoadReader = jest.fn<Promise<ReaderState>, []>();
const mockImportReader = jest.fn<Promise<ReaderState>, []>();
const mockCommitReader = jest.fn<Promise<ReaderChange>, []>();
jest.mock('@/platform/storage/readerDataStore', () => ({
  commitReaderCommand: () => mockCommitReader(),
  loadReaderState: () => mockLoadReader(),
  subscribeReaderStorageFreeze: () => jest.fn(),
  importReaderDataBackup: () => mockImportReader()
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async () => null),
    setItem: jest.fn(async () => undefined)
  }
}));

jest.mock('expo-notifications', () => ({
  addNotificationResponseReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  clearLastNotificationResponse: jest.fn(() => undefined),
  getLastNotificationResponse: jest.fn(() => null)
}));

jest.mock('@/platform/notifications/notificationSystem', () =>
  jest.requireActual<typeof import('../notificationSystemMock')>('../notificationSystemMock').mockNotificationSystem()
);

jest.mock('@/platform/notifications/notificationWorker', () => ({
  runNotificationBackgroundWorker: jest.fn(async () => ({
    status: 'success',
    delivered: 0,
    failedSources: 0,
    timedOut: false
  }))
}));

const mockContentDisableReleases: (() => void)[] = [];

jest.mock('@/platform/notifications/notificationStore', () => {
  const actual = jest.requireActual<typeof import('@/platform/notifications/notificationStore')>(
    '@/platform/notifications/notificationStore'
  );
  const store = {
    ...actual,
    clearNotificationSourceForContentDisable: jest.fn(
      (...args: Parameters<typeof actual.clearNotificationSourceForContentDisable>) =>
        new Promise<Awaited<ReturnType<typeof actual.clearNotificationSourceForContentDisable>>>((resolve, reject) => {
          mockContentDisableReleases.push(() => {
            void actual.clearNotificationSourceForContentDisable(...args).then(resolve, reject);
          });
        })
    ),
    loadNotificationState: jest.fn(actual.loadNotificationState),
    markAndroidNotificationPermissionRequestStarted: jest.fn(actual.markAndroidNotificationPermissionRequestStarted),
    recordNotificationDelivery: jest.fn(actual.recordNotificationDelivery),
    recordNotificationSnapshot: jest.fn(actual.recordNotificationSnapshot),
    resetNotificationSourceIdentity: jest.fn(actual.resetNotificationSourceIdentity),
    setGlobalNotificationIntent: jest.fn(actual.setGlobalNotificationIntent),
    setSourceNotificationIntent: jest.fn(actual.setSourceNotificationIntent)
  };
  return {
    ...store,
    notificationWorkerStore: {
      load: store.loadNotificationState,
      record: store.recordNotificationDelivery,
      clearForContentDisable: store.clearNotificationSourceForContentDisable
    }
  };
});

function notificationResponse(
  source: string,
  identifier: string,
  date: number,
  openReceiptId?: string
): Notifications.NotificationResponse {
  return {
    actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
    notification: {
      date,
      request: {
        identifier,
        content: {
          title: null,
          subtitle: null,
          body: null,
          data: { source, ...(openReceiptId ? { openReceiptId } : {}) },
          categoryIdentifier: null,
          threadIdentifier: null,
          sound: null
        },
        trigger: null
      }
    }
  };
}

function nodeSeekSessions(identityTrust: 'confirmed' | 'unknown' | 'none', userId = '42') {
  const sessions = projectTestAccountSessions(
    createSiteSessionStates({
      nodeseek: {
        site: 'nodeseek',
        status: 'logged-in',
        cookieSummary: [],
        isVerifying: false,
        currentUser: {
          source: 'nodeseek',
          id: userId,
          username: 'alice',
          url: `https://www.nodeseek.com/space/${userId}`
        }
      }
    })
  );
  return {
    ...sessions,
    nodeseek: {
      ...sessions.nodeseek,
      canWrite: identityTrust === 'confirmed',
      identityTrust
    }
  };
}

function nodeSeekAndLinuxDoSessions() {
  const sessions = projectTestAccountSessions(
    createSiteSessionStates({
      nodeseek: {
        site: 'nodeseek',
        status: 'logged-in',
        cookieSummary: [],
        isVerifying: false,
        currentUser: {
          source: 'nodeseek',
          id: '42',
          username: 'alice',
          url: 'https://www.nodeseek.com/space/42'
        }
      },
      linuxdo: {
        site: 'linuxdo',
        status: 'logged-in',
        cookieSummary: [],
        isVerifying: false,
        currentUser: {
          source: 'linuxdo',
          id: '84',
          username: 'bob',
          url: 'https://linux.do/u/bob'
        }
      }
    })
  );
  return {
    ...sessions,
    nodeseek: { ...sessions.nodeseek, canWrite: true, identityTrust: 'confirmed' as const },
    linuxdo: { ...sessions.linuxdo, canWrite: true, identityTrust: 'confirmed' as const }
  };
}

function runtimeOptions(
  openSource = jest.fn(() => true),
  sessions = projectTestAccountSessions(createSiteSessionStates()),
  enabledNotificationSources: readonly NotificationSource[] = []
) {
  const privateAccessAllowed = (source: NotificationSource, identityKey: string) => {
    const session = sessions[source];
    const userId = String(session.currentUser?.id || '').trim();
    return session.isLoggedIn && session.identityTrust === 'confirmed' && `${source}:${userId}` === identityKey;
  };
  return {
    appActive: false,
    contentSourcesReady: true,
    enabledNotificationSources,
    fetcher: jest.fn(),
    getLinuxDoUserAgent: jest.fn(() => 'linux.do'),
    getNodeSeekUserAgent: jest.fn(() => 'NodeSeek'),
    onSessionExpired: jest.fn(),
    requestAccountRecheck: jest.fn(),
    openSource,
    privateAccessAllowed,
    remoteReady: true,
    sessionEpochs: initialForumSessionEpochs,
    sessions
  };
}

// Query notifies observers on a timer. Advancing it in act also settles the resulting durable write and badge update.
function useSnapshotClock() {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
}

async function settleStartedRuntimeTasks(unmount = true) {
  if (unmount) await cleanup();
  await act(async () => {
    let settledCount = -1;
    while (true) {
      const tasks = [
        ...jest.mocked(clearNotificationSourceForContentDisable).mock.results,
        ...jest.mocked(loadNotificationState).mock.results,
        ...jest.mocked(markAndroidNotificationPermissionRequestStarted).mock.results,
        ...jest.mocked(recordNotificationDelivery).mock.results,
        ...jest.mocked(recordNotificationSnapshot).mock.results,
        ...jest.mocked(resetNotificationSourceIdentity).mock.results,
        ...jest.mocked(setGlobalNotificationIntent).mock.results,
        ...jest.mocked(setSourceNotificationIntent).mock.results,
        ...jest.mocked(dismissSourceNotification).mock.results,
        ...jest.mocked(runNotificationBackgroundWorker).mock.results,
        ...jest.mocked(syncNotificationBackgroundRegistration).mock.results
      ].map(({ value }) => Promise.resolve(value));
      mockContentDisableReleases.splice(0).forEach((release) => release());
      const stable = tasks.length === settledCount;
      settledCount = tasks.length;
      await Promise.allSettled(tasks);
      if (stable) break;
    }
  });
}

describe('notification runtime', () => {
  it.each([
    [401, 'expired'],
    [403, 'anonymous'],
    [404, 'anonymous'],
    [403, 'same'],
    [404, 'same'],
    [403, 'unknown'],
    [404, 'unknown']
  ] as const)('recovers detail HTTP %s through the production Account runtime after %s', async (status, outcome) => {
    useSnapshotClock();
    appQueryClient.clear();
    appQueryClient.setQueryData(
      accountQueryKeys.snapshot('linuxdo'),
      accountSessionSnapshotFromEvent(createAccountSessionSnapshot('linuxdo'), {
        type: 'session-updated',
        loggedIn: true,
        currentUser: { source: 'linuxdo', id: 'alice', username: 'alice', url: 'https://linux.do/u/alice' }
      })
    );
    const readStorage = jest.mocked(AsyncStorage.getItem);
    const writeStorage = jest.mocked(AsyncStorage.setItem);
    const previousStorageRead = readStorage.getMockImplementation()!;
    const previousStorageWrite = writeStorage.getMockImplementation()!;
    const storedNotifications = defaultNotificationState();
    storedNotifications.sources.linuxdo.identityKey = 'linuxdo:alice';
    const persisted = new Map([
      ['account-session.migration.v1', '1'],
      [
        'account-session.v1.linuxdo',
        JSON.stringify({
          version: 1,
          state: 'authenticated',
          identity: { source: 'linuxdo', id: 'alice', username: 'alice', url: 'https://linux.do/u/alice' }
        })
      ],
      [NOTIFICATION_STORAGE_KEY, JSON.stringify(storedNotifications)]
    ]);
    readStorage.mockImplementation(async (key) => persisted.get(key) ?? null);
    writeStorage.mockImplementation(async (key, value) => {
      persisted.set(key, value);
    });
    const userAgentRead = jest
      .spyOn(SecureStore, 'getItemAsync')
      .mockImplementation(async (key) => (key.endsWith('-user-agent') ? 'Saved fixture browser UA' : null));
    const accountResponse = Promise.withResolvers<Response>();
    let restored = false;
    const fetcher = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(async (url) => {
      if (url.endsWith('/session/current.json'))
        return restored ? new Response('{"current_user":{"username":"alice"}}') : accountResponse.promise;
      if (url.endsWith('/latest')) return new Response('<html></html>');
      if (url === 'https://linux.do/cdn-cgi/trace') return new Response('ip=192.0.2.17\nhttp=h2\n');
      if (url.includes('/t/201'))
        return restored
          ? new Response(
              JSON.stringify({
                id: 201,
                title: '恢复后的私信',
                slug: 'private-topic',
                archetype: 'private_message',
                posts_count: 1,
                created_at: '2026-10-01T00:00:00Z',
                post_stream: {
                  stream: [1],
                  posts: [{ id: 1, post_number: 1, username: 'bob', cooked: '<p>恢复后的正文</p>' }]
                }
              })
            )
          : new Response('{"errors":["您需要登录才能执行此操作。"]}', { status });
      throw new Error(`Unexpected notification request ${url}`);
    });
    const notify = jest.fn();
    const item: ForumNotification = {
      source: 'linuxdo',
      id: 'pm:201',
      kind: 'private-message',
      actor: { name: 'Bob' },
      title: '私信',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation', conversationId: '201' }
    };
    let committedAccount!: ReturnType<typeof useAccountRuntime>;
    function Harness() {
      const account = useAccountRuntime({
        appActive: true,
        enabledSources: ['linuxdo'],
        fetcher,
        loginNavigation: { linuxdo: () => true, nodeseek: () => true, yaohuo: () => true, nodeimage: () => true },
        notify,
        nodeSeekRecoveryThreshold: 1,
        openUser: async () => undefined,
        ready: true,
        screen: 'notifications',
        webViewBlockMessage: ''
      });
      React.useLayoutEffect(() => {
        committedAccount = account;
      }, [account]);
      const notifications = useNotificationsRuntime({
        ...runtimeOptions(),
        enabledNotificationSources: ['linuxdo'],
        fetcher,
        sessions: account.read.accountSessionViewModels,
        sessionEpochs: account.read.forumSessionEpochs,
        privateAccessAllowed: account.read.notificationPrivateAccessAllowed,
        getLinuxDoUserAgent: account.read.getLinuxDoUserAgent,
        getNodeSeekUserAgent: account.read.getNodeSeekUserAgent,
        onSessionExpired: account.write.onSessionExpired,
        requestAccountRecheck: account.write.requestAccountRecheck
      });
      const runtime: NotificationRouteRuntimeValue = {
        ...notifications,
        contentWidth: 360,
        notify,
        reconcileAccountStatus: account.read.reconcileAccountStatus,
        openAccountSurface: async (_source, message, recovery) => {
          await account.hosts.showLinuxDoVerification(message, recovery);
        },
        composer: {
          ensureNodeImageApiKey: account.write.ensureNodeImageApiKey,
          ensureWritableSession: account.write.ensureWritableSession,
          isWritableSessionTicketCurrent: account.write.isWritableSessionTicketCurrent,
          getDiscourseEmojiUrls: account.read.readGateway.getEmojiUrls
        }
      };
      if (!account.read.sessionsReady) return account.hosts.element;
      return (
        <NavigationContainer>
          <NotificationRouteRuntimeProvider value={runtime}>
            <NotificationDetailRoute
              navigation={{ navigate: jest.fn(), setOptions: jest.fn() } as never}
              route={{
                key: 'detail',
                name: 'NotificationDetail',
                params: { notification: item, identityKey: 'linuxdo:alice' }
              }}
            />
          </NotificationRouteRuntimeProvider>
          {account.hosts.element}
        </NavigationContainer>
      );
    }
    const view = await settleLocalIdentityRestore('linuxdo', () => render(<Harness />, { wrapper: QueryTestWrapper }));
    const probes = () => fetcher.mock.calls.filter(([url]) => url.endsWith('/session/current.json'));
    try {
      await waitFor(() => expect(committedAccount.read.sessionsReady).toBe(true));
      await waitFor(() => expect(fetcher.mock.calls.filter(([url]) => url.includes('/t/201'))).toHaveLength(1));
      await waitFor(() => expect(probes()).toHaveLength(1));
      await act(async () => {
        // Concurrent reads share the real Account controller's in-flight probe.
        const concurrentCheck = committedAccount.write.requestAccountRecheck(
          'linuxdo',
          committedAccount.read.forumSessionEpochs.linuxdo
        );
        if (outcome === 'expired') {
          accountResponse.resolve(new Response('', { status: 404 }));
        } else {
          accountResponse.resolve(
            outcome === 'unknown'
              ? new Response('{"errors":["您需要登录才能执行此操作。"]}', { status: 403 })
              : new Response(JSON.stringify({ current_user: outcome === 'anonymous' ? null : { username: 'alice' } }))
          );
        }
        await concurrentCheck;
      });
      await waitFor(() => expect(committedAccount.read.accountSessionViewModels.linuxdo.isVerifying).toBe(false));
      expect(probes()).toHaveLength(1);
      expect(committedAccount.read.accountSessionViewModels.linuxdo.isLoggedIn).toBe(
        outcome !== 'anonymous' && outcome !== 'expired'
      );
      if (outcome === 'unknown')
        await waitFor(() => expect(committedAccount.read.accountSessionViewModels.linuxdo.lastError).toBeTruthy());
      await waitFor(() => expect(view.getByText('去登录')).toBeTruthy());
      await fireEvent.press(view.getByText('去登录'));
      await waitFor(() => expect(view.getByTestId('notification-login-webview')).toBeTruthy());
      expect(committedAccount.hosts.linuxDoVerificationVisible).toBe(true);
      expect(fetcher.mock.calls.filter(([url]) => url.includes('/t/201'))).toHaveLength(1);
      restored = true;
      await fireEvent(view.getByTestId('notification-login-webview'), 'message', {
        nativeEvent: {
          url: 'https://linux.do',
          data: JSON.stringify({
            type: 'linuxdo-webview',
            documentKey: 'https://linux.do/latest:1234',
            userAgent: 'Saved fixture browser UA',
            status: 'logged-in',
            hasChallengeMarker: false,
            hasSessionInitialization: true
          })
        }
      });
      await fireEvent.press(view.getByText('检测登录'));
      await waitFor(() => expect(committedAccount.hosts.linuxDoVerificationVisible).toBe(false));
      await waitFor(() => expect(view.getByText('恢复后的正文')).toBeTruthy());
      expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    } finally {
      accountResponse.resolve(new Response('{"current_user":{"username":"alice"}}'));
      await view.unmount();
      await settleStartedRuntimeTasks(false);
      userAgentRead.mockRestore();
      readStorage.mockImplementation(previousStorageRead);
      writeStorage.mockImplementation(previousStorageWrite);
    }
  });

  it.each([
    '{"version":1,"globalEnabled":true,"sources":',
    JSON.stringify({ ...defaultNotificationState(), version: 2 })
  ])(
    'keeps unreadable storage untouched on cold start and retries when it becomes readable (%#)',
    async (corrupted) => {
      let persisted = corrupted;
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
      const options = runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek', 'linuxdo', 'yaohuo']);
      const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
      try {
        await settleStartedRuntimeTasks(false);
        expect(AsyncStorage.setItem).not.toHaveBeenCalled();
        expect(persisted).toBe(corrupted);
        expect(hook.result.current.ready).toBe(false);
        expect(hook.result.current.initializationError).toContain('存储');

        const repaired = defaultNotificationState();
        repaired.globalEnabled = true;
        repaired.hasOptedIn = true;
        repaired.sources.nodeseek = {
          intentEnabled: true,
          identityKey: 'nodeseek:42',
          baselineReady: true,
          deliveredIds: ['kept']
        };
        persisted = JSON.stringify(repaired);
        await act(() => hook.result.current.retryInitialization());
        expect(hook.result.current.ready).toBe(true);
        expect(hook.result.current.initializationError).toBe('');
        expect(hook.result.current.state).toEqual(repaired);
        expect(AsyncStorage.setItem).not.toHaveBeenCalled();
      } finally {
        await settleStartedRuntimeTasks();
      }
    }
  );

  it('retries failed storage restoration once and preserves the persisted watermark and settings', async () => {
    const stored = defaultNotificationState();
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['old'],
      lastSuccessAt: '2026-09-15T00:00:00.000Z',
      unreadCount: 80
    };
    const persisted = JSON.stringify(stored);
    jest
      .mocked(AsyncStorage.getItem)
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValue(persisted);
    const options = runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek', 'linuxdo', 'yaohuo']);
    const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(hook.result.current.initializationError).toContain('存储'));
    await expect(hook.result.current.setGlobalEnabled(true)).rejects.toThrow();
    await expect(hook.result.current.setSourceEnabled('nodeseek', false)).rejects.toThrow();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    await act(async () => {
      const first = hook.result.current.retryInitialization();
      expect(hook.result.current.retryInitialization()).toBe(first);
      await first;
    });
    expect(hook.result.current.ready).toBe(true);
    expect(hook.result.current.initializationError).toBe('');
    expect(hook.result.current.state.sources.nodeseek).toEqual(stored.sources.nodeseek);
    expect(await loadNotificationState()).toEqual(stored);
    await settleStartedRuntimeTasks();
  });

  it('keeps restored in-app messages available when permission probing throws', async () => {
    jest.mocked(notificationPermissionGranted).mockRejectedValue(new Error('permission unavailable'));
    const hook = await renderHook(
      () => useNotificationsRuntime(runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek'])),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    expect(hook.result.current.activeSources).toContain('nodeseek');
    expect(hook.result.current.permission).toBe('unavailable');
    expect(hook.result.current.initializationError).toContain('权限');
    expect(hook.result.current.backgroundEnabled).toBe(false);
    expect(presentSourceNotification).not.toHaveBeenCalled();
    const reads = jest.mocked(loadNotificationState).mock.calls.length;
    jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
    await act(async () => {
      await hook.result.current.retryInitialization();
    });
    expect(hook.result.current.permission).toBe('denied');
    expect(hook.result.current.initializationError).toBe('');
    expect(loadNotificationState).toHaveBeenCalledTimes(reads);
    await settleStartedRuntimeTasks();
  });

  it('checks Android permission once at startup and revalidates revocation when returning to the App', async () => {
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['old']
    };
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    jest
      .mocked(notificationPermissionGranted)
      .mockResolvedValueOnce(true)
      .mockRejectedValue(new Error('transient permission read error'));
    let options = {
      ...runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek', 'linuxdo', 'yaohuo']),
      appActive: true,
      remoteReady: false
    };
    const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    try {
      await settleStartedRuntimeTasks(false);
      expect(hook.result.current.permission).toBe('granted');
      expect(hook.result.current.backgroundEnabled).toBe(true);
      expect(notificationPermissionGranted).toHaveBeenCalledTimes(1);

      jest.mocked(notificationPermissionGranted).mockResolvedValueOnce(false);
      options = { ...options, appActive: false };
      await hook.rerender(undefined);
      options = { ...options, appActive: true };
      await hook.rerender(undefined);
      await waitFor(() => expect(hook.result.current.permission).toBe('denied'));
      expect(hook.result.current.backgroundEnabled).toBe(false);
      expect(hook.result.current.initializationError).toBe('');
      expect(notificationPermissionGranted).toHaveBeenCalledTimes(2);

      options = { ...options, appActive: false };
      await hook.rerender(undefined);
      options = { ...options, appActive: true };
      await hook.rerender(undefined);
      await waitFor(() => expect(hook.result.current.permission).toBe('unavailable'));
      expect(hook.result.current.activeSources).toContain('nodeseek');
      expect(notificationPermissionGranted).toHaveBeenCalledTimes(3);

      jest.mocked(notificationPermissionGranted).mockResolvedValueOnce(true);
      await act(() => hook.result.current.retryInitialization());
      expect(hook.result.current.permission).toBe('granted');
      expect(hook.result.current.initializationError).toBe('');
      expect(hook.result.current.backgroundEnabled).toBe(true);
      expect(notificationPermissionGranted).toHaveBeenCalledTimes(4);
    } finally {
      await settleStartedRuntimeTasks();
    }
  });

  it('clears an earlier permission error after the user successfully requests permission', async () => {
    jest.mocked(notificationPermissionGranted).mockRejectedValue(new Error('permission read failed'));
    jest.mocked(requestNotificationPermission).mockResolvedValue(true);
    const hook = await renderHook(() => useNotificationsRuntime({ ...runtimeOptions(), appActive: true }), {
      wrapper: QueryTestWrapper
    });
    try {
      await waitFor(() => expect(hook.result.current.initializationError).toContain('权限'));
      await act(async () => {
        await expect(hook.result.current.setGlobalEnabled(true)).resolves.toEqual({
          status: 'completed',
          granted: true
        });
      });
      expect(hook.result.current.permission).toBe('granted');
      expect(hook.result.current.initializationError).toBe('');
      expect(notificationPermissionGranted).toHaveBeenCalledTimes(1);
      expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
    } finally {
      await settleStartedRuntimeTasks();
    }
  });

  it('does not publish a late initialization after unmount', async () => {
    const pending = Promise.withResolvers<string | null>();
    jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(pending.promise);
    const hook = await renderHook(() => useNotificationsRuntime(runtimeOptions()), { wrapper: QueryTestWrapper });
    const before = hook.result.current;
    await hook.unmount();
    await act(async () => {
      pending.resolve(JSON.stringify(defaultNotificationState()));
    });
    expect(before.ready).toBe(false);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(syncNotificationBackgroundRegistration).not.toHaveBeenCalled();
    await settleStartedRuntimeTasks(false);
  });

  it('shares held initialization across Strict effect replay', async () => {
    const pending = Promise.withResolvers<string | null>();
    const permission = Promise.withResolvers<boolean>();
    jest.mocked(notificationPermissionGranted).mockReturnValueOnce(permission.promise);
    jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(pending.promise);
    const options = runtimeOptions();
    let latest: ReturnType<typeof useNotificationsRuntime> | undefined;
    function Harness() {
      const current = useNotificationsRuntime(options);
      React.useLayoutEffect(() => {
        latest = current;
      }, [current]);
      return null;
    }
    const renderer = createRoot({ isStrictMode: true });
    try {
      await act(() =>
        renderer.render(
          <QueryTestWrapper>
            <Harness />
          </QueryTestWrapper>
        )
      );
      expect(loadNotificationState).toHaveBeenCalledTimes(1);
      expect(notificationPermissionGranted).toHaveBeenCalledTimes(1);
      await act(async () => pending.resolve(JSON.stringify(defaultNotificationState())));
      expect(latest?.ready).toBe(true);
      expect(latest?.permission).toBe('checking');
      expect(latest?.backgroundEnabled).toBe(false);
      await act(async () => permission.resolve(false));
      expect(latest?.permission).toBe('denied');
      expect(loadNotificationState).toHaveBeenCalledTimes(1);
    } finally {
      permission.resolve(false);
      pending.resolve(JSON.stringify(defaultNotificationState()));
      await act(() => renderer.unmount());
      await settleStartedRuntimeTasks(false);
    }
  });

  it('records restoration failure without starting notification reads', async () => {
    jest.mocked(loadNotificationState).mockRejectedValueOnce(new Error('storage PRIVATE_RESTORE'));
    const recordedEvents = captureDiagnosticEvents();
    try {
      const hook = await renderHook(() => useNotificationsRuntime(runtimeOptions()), { wrapper: QueryTestWrapper });
      await waitFor(() =>
        expect(recordedEvents).toContainEqual(
          expect.objectContaining({
            operation: 'notification-runtime',
            phase: 'finish',
            outcome: 'failure',
            reason: 'storage_error'
          })
        )
      );
      expect(hook.result.current.ready).toBe(false);
      expect(runNotificationBackgroundWorker).not.toHaveBeenCalled();
      expect(JSON.stringify(recordedEvents)).not.toContain('PRIVATE_RESTORE');
      await hook.unmount();
    } finally {
      setDiagnosticWriter(null);
    }
  });
  it('waits for the account surface barrier to close before exposing notification reads', async () => {
    let persisted: string | null = null;
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    let barrierOpen = true;
    const options = runtimeOptions(
      jest.fn(() => true),
      nodeSeekAndLinuxDoSessions(),
      ['nodeseek', 'linuxdo']
    );
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...options,
          privateAccessAllowed: (source, identityKey) =>
            !(source === 'linuxdo' && barrierOpen) && options.privateAccessAllowed(source, identityKey)
        }),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    expect(hook.result.current.identityKeys.linuxdo).toBe('linuxdo:84');
    expect(hook.result.current.activeSources).toEqual(['nodeseek']);
    barrierOpen = false;
    await act(async () => hook.rerender({}));
    expect(hook.result.current.activeSources).toEqual(['nodeseek', 'linuxdo']);
    await act(async () => {
      hook.result.current.reportReadError('linuxdo', { kind: 'verification-required', message: '请验证' }, 0);
    });
    barrierOpen = true;
    await act(async () => hook.rerender({}));
    expect(hook.result.current.activeSources).toEqual(['nodeseek', 'linuxdo']);
    expect(hook.result.current.getReadBlock('linuxdo')?.kind).toBe('verification-required');
    await settleStartedRuntimeTasks();
  });

  it('pauses Android registration during verification while keeping the affected route recoverable', async () => {
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.linuxdo.identityKey = 'linuxdo:84';
    stored.sources.linuxdo.intentEnabled = true;
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const options = runtimeOptions(undefined, nodeSeekAndLinuxDoSessions(), ['linuxdo']);
    let barrierOpen = false;
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...options,
          privateAccessAllowed: (source, identity) => !barrierOpen && options.privateAccessAllowed(source, identity)
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(hook.result.current.backgroundEnabled).toBe(true));
    await act(async () => {
      hook.result.current.reportReadError('linuxdo', { kind: 'verification-required', message: '请验证' }, 0);
      barrierOpen = true;
      await hook.rerender({});
    });
    expect(hook.result.current.activeSources).toEqual(['linuxdo']);
    expect(hook.result.current.backgroundEnabled).toBe(false);
    expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(expect.anything(), true, []);

    barrierOpen = false;
    await act(async () => {
      hook.result.current.clearReadBlock('linuxdo', 0);
      await hook.rerender({});
    });
    await waitFor(() => expect(hook.result.current.backgroundEnabled).toBe(true));
    expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(expect.anything(), true, ['linuxdo']);
    await settleStartedRuntimeTasks();
  });

  it.each(['epoch', 'confirmed-login'] as const)(
    'releases only the current source read block after %s changes',
    async (change) => {
      const stored = defaultNotificationState();
      stored.sources.nodeseek.identityKey = 'nodeseek:42';
      stored.sources.linuxdo.identityKey = 'linuxdo:84';
      let persisted = JSON.stringify(stored);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
      const sessions = nodeSeekAndLinuxDoSessions();
      let currentSessions = sessions;
      let epochs = { ...initialForumSessionEpochs };
      const options = runtimeOptions(
        jest.fn(() => true),
        sessions,
        ['nodeseek', 'linuxdo']
      );
      const hook = await renderHook(
        () => useNotificationsRuntime({ ...options, sessions: currentSessions, sessionEpochs: epochs }),
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(hook.result.current.ready).toBe(true));
      await act(async () => {
        hook.result.current.reportReadError('linuxdo', { kind: 'login-required', message: '请登录' }, epochs.linuxdo);
        hook.result.current.reportReadError(
          'nodeseek',
          { kind: 'verification-required', message: '请验证' },
          epochs.nodeseek
        );
      });
      expect(hook.result.current.getReadBlock('linuxdo')?.kind).toBe('login-required');
      if (change === 'epoch') epochs = { ...epochs, linuxdo: epochs.linuxdo + 1 };
      else
        currentSessions = { ...sessions, linuxdo: { ...sessions.linuxdo, lastVerifiedAt: '2026-09-07T00:00:00.000Z' } };
      await act(async () => hook.rerender({}));
      expect(hook.result.current.getReadBlock('linuxdo')).toBeUndefined();
      expect(hook.result.current.getReadBlock('nodeseek')?.kind).toBe('verification-required');
      if (change === 'epoch') {
        await act(async () =>
          hook.result.current.reportReadError(
            'linuxdo',
            { kind: 'login-required', message: '过期请求' },
            initialForumSessionEpochs.linuxdo
          )
        );
        expect(hook.result.current.getReadBlock('linuxdo')).toBeUndefined();
      }
      await settleStartedRuntimeTasks();
    }
  );

  it('pauses a challenged source while other foreground notification polling continues', async () => {
    useSnapshotClock();
    let persisted: string | null = null;
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    try {
      let challenged = true;
      const fetcher = jest.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('linux.do'))
          return challenged
            ? new Response('<title>Just a moment...</title>', { status: 403, headers: { 'content-type': 'text/html' } })
            : new Response(JSON.stringify({ notifications: [] }));
        return new Response(JSON.stringify({ atMe: 0, reply: 0, message: 0 }));
      });
      const options = runtimeOptions(
        jest.fn(() => true),
        nodeSeekAndLinuxDoSessions(),
        ['nodeseek', 'linuxdo']
      );
      const hook = await renderHook(
        () =>
          useNotificationsRuntime({
            ...options,
            appActive: true,
            fetcher
          }),
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(hook.result.current.getReadBlock('linuxdo')?.kind).toBe('verification-required'));
      await act(async () => hook.result.current.setCenterVisible(true));
      const linuxCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes('linux.do')).length;
      const nodeSeekCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes('nodeseek.com')).length;
      const beforeLinux = linuxCalls();
      const beforeNodeSeek = nodeSeekCalls();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120_001);
      });
      expect(linuxCalls()).toBe(beforeLinux);
      expect(nodeSeekCalls()).toBeGreaterThan(beforeNodeSeek);
      challenged = false;
      await act(async () => {
        hook.result.current.clearReadBlock('linuxdo', initialForumSessionEpochs.linuxdo);
        await hook.result.current.refreshSnapshots();
      });
      expect(linuxCalls()).toBe(beforeLinux + 1);
      expect(hook.result.current.getReadBlock('linuxdo')).toBeUndefined();
      jest.useRealTimers();
      await settleStartedRuntimeTasks();
    } finally {
      await cleanup();
      jest.useRealTimers();
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.replaceProperty(
      sourceLifecycle,
      'notificationSourceLifecycles',
      sourceLifecycle.createNotificationSourceLifecycleRegistry()
    );
    appQueryClient.clear();
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(null);
    jest.mocked(AsyncStorage.setItem).mockResolvedValue(undefined);
    jest.mocked(Notifications.getLastNotificationResponse).mockReturnValue(null);
    jest.mocked(ensureMessageNotificationChannel).mockResolvedValue(undefined);
    jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
    jest.mocked(requestNotificationPermission).mockResolvedValue(false);
    jest.mocked(presentSourceNotification).mockImplementation(async (_source, _digest, identifier) => identifier);
    jest.mocked(runNotificationBackgroundWorker).mockResolvedValue({
      status: 'success',
      delivered: 0,
      failedSources: 0,
      timedOut: false
    });
    jest.mocked(syncNotificationBackgroundRegistration).mockResolvedValue(false);
  });

  afterEach(async () => {
    try {
      await settleStartedRuntimeTasks();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not read credentials or start notification work before content-source settings are ready', async () => {
    useSnapshotClock();
    let contentSourcesReady = false;
    const stored = defaultNotificationState();
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const fetcher = jest.fn(
      async () =>
        new Response(JSON.stringify({ atMe: 0, reply: 0, message: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );

    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed')
          ),
          appActive: true,
          contentSourcesReady,
          enabledNotificationSources: ['nodeseek'],
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );

    expect(hook.result.current.ready).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    expect(runNotificationBackgroundWorker).not.toHaveBeenCalled();
    expect(syncNotificationBackgroundRegistration).not.toHaveBeenCalled();
    expect(Notifications.addNotificationResponseReceivedListener).not.toHaveBeenCalled();
    contentSourcesReady = true;
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalled();
    await settleStartedRuntimeTasks();
  });

  it('preserves notification intent and delivery state through Reader recovery and failed import', async () => {
    mockLoadReader.mockRejectedValueOnce(new Error('disk unavailable'));
    mockImportReader.mockRejectedValueOnce(new Error('bad backup'));
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    stored.sources.nodeseek.intentEnabled = true;
    stored.sources.nodeseek.deliveredIds = ['previous-delivery'];
    const persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(persisted);
    const fetcher = jest.fn(async () => new Response('{"atMe":0,"reply":0,"message":0}'));
    const notify = jest.fn();
    const options = runtimeOptions(
      jest.fn(() => true),
      nodeSeekSessions('confirmed')
    );
    const hook = await renderHook(
      () => {
        const reader = useReaderRuntime({ notify });
        const trusted = reader.readerStatus === 'ready';
        const projection = projectContentSourcePreferences(reader.readerData.settings.contentSources, trusted);
        const notifications = useNotificationsRuntime({
          ...options,
          contentSourcesReady: trusted,
          enabledNotificationSources: projection.notificationSources,
          fetcher
        });
        return { reader, notifications };
      },
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.reader.readerStatus).toBe('recovery'));
    await act(async () => {
      await expect(hook.result.current.reader.importBackup('bad')).rejects.toThrow('bad backup');
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(clearNotificationSourceForContentDisable).not.toHaveBeenCalled();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(hook.result.current.notifications.ready).toBe(false);
    const restored = createEmptyReaderState();
    restored.settings.contentSources = restored.settings.contentSources.map((entry) => ({
      ...entry,
      enabled: entry.source === 'nodeseek'
    }));
    mockImportReader.mockResolvedValueOnce(restored);
    await act(async () => {
      await hook.result.current.reader.importBackup('restored');
    });
    await waitFor(() => expect(hook.result.current.notifications.ready).toBe(true));
    expect(hook.result.current.notifications.state.globalEnabled).toBe(true);
    expect(hook.result.current.notifications.state.sources.nodeseek.intentEnabled).toBe(true);
    await settleStartedRuntimeTasks();
  });

  it.each(['rollback', 'commit', 'batched re-enable'] as const)(
    'suspends reads but only clears delivery after SQLite confirms a source change (%s)',
    async (outcome) => {
      const initial = createEmptyReaderState();
      mockLoadReader.mockResolvedValueOnce(initial);
      const write = Promise.withResolvers<ReaderChange>();
      mockCommitReader.mockReturnValueOnce(write.promise);
      const stored = defaultNotificationState();
      stored.globalEnabled = true;
      stored.sources.nodeseek = {
        intentEnabled: true,
        identityKey: 'nodeseek:42',
        baselineReady: true,
        deliveredIds: ['reply:known'],
        unreadCount: 4,
        notificationIdentifier: 'android-id'
      };
      let raw = JSON.stringify(stored);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => raw);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        raw = value;
      });
      const options = runtimeOptions(undefined, nodeSeekSessions('confirmed'));
      const notify = jest.fn();
      const hook = await renderHook(
        () => {
          const reader = useReaderRuntime({ notify });
          const ready = reader.readerStatus === 'ready';
          const notifications = useNotificationsRuntime({
            ...options,
            contentSourcesReady: ready,
            enabledNotificationSources: projectContentSourcePreferences(
              reader.readerData.settings.contentSources,
              ready
            ).notificationSources,
            committedNotificationSources: {
              enabled: projectContentSourcePreferences(reader.committedContentSources.preferences, ready)
                .notificationSources,
              disableCounts: reader.committedContentSources.disableCounts
            }
          });
          return { reader, notifications };
        },
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(hook.result.current.notifications.activeSources).toContain('nodeseek'));
      const command = {
        type: 'settings',
        patch: { kind: 'set-source-enabled', source: 'nodeseek', enabled: false }
      } as const;
      await act(async () => hook.result.current.reader.commitReaderData(command));
      await settleStartedRuntimeTasks(false);
      expect(hook.result.current.notifications.activeSources).not.toContain('nodeseek');
      expect(JSON.parse(raw).sources.nodeseek).toEqual(stored.sources.nodeseek);
      expect(dismissSourceNotification).not.toHaveBeenCalledWith('nodeseek', 'android-id', 'nodeseek:42');
      const reenable = Promise.withResolvers<ReaderChange>();
      if (outcome === 'batched re-enable') {
        mockCommitReader.mockReturnValueOnce(reenable.promise);
        await act(async () =>
          hook.result.current.reader.commitReaderData({
            type: 'settings',
            patch: { ...command.patch, enabled: true }
          })
        );
      }
      await act(async () => {
        if (outcome === 'rollback') write.reject(new Error('SQLite write failed'));
        else write.resolve({ ...readerCommandChange(initial, command), changed: [] });
        if (outcome === 'batched re-enable')
          reenable.resolve({ membership: [], counts: {}, settings: initial.settings, changed: [] });
      });
      await settleStartedRuntimeTasks(false);
      if (outcome === 'rollback') {
        expect(hook.result.current.notifications.activeSources).toContain('nodeseek');
        expect(JSON.parse(raw).sources.nodeseek).toEqual(stored.sources.nodeseek);
        expect(dismissSourceNotification).not.toHaveBeenCalledWith('nodeseek', 'android-id', 'nodeseek:42');
      } else {
        expect(JSON.parse(raw).sources.nodeseek).toMatchObject({ baselineReady: false, deliveredIds: [] });
        expect(
          jest.mocked(dismissSourceNotification).mock.calls.filter(([source]) => source === 'nodeseek')
        ).toHaveLength(1);
      }
      await settleStartedRuntimeTasks();
    }
  );

  it('clears disabled content-source delivery state while preserving notification intent and trusted identity', async () => {
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:known'],
      lastSuccessAt: '2026-08-03T00:00:00Z',
      unreadCount: 4,
      notificationIdentifier: 'android-id'
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });

    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed')
          ),
          enabledNotificationSources: []
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    await settleStartedRuntimeTasks(false);
    await waitFor(() =>
      expect(hook.result.current.state.sources.nodeseek).toEqual({
        intentEnabled: true,
        identityKey: 'nodeseek:42',
        deliveryGeneration: 1,
        baselineReady: false,
        deliveredIds: []
      })
    );
    expect(hook.result.current.activeSources).toEqual([]);
    expect(hook.result.current.unreadTotal).toBe(0);
    expect(dismissSourceNotification).toHaveBeenCalledWith('nodeseek', 'android-id', 'nodeseek:42');
    await settleStartedRuntimeTasks();
  });

  it('cancels the previous aggregate notification owner without aborting the new enabled-set owner', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    let enabledNotificationSources: readonly NotificationSource[] = ['nodeseek'];
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed')
          ),
          enabledNotificationSources
        }),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    await waitFor(() => expect(syncNotificationBackgroundRegistration).toHaveBeenCalled());

    const oldKey = forumQueryKeys.notificationList({
      source: 'all',
      identityKey: hook.result.current.identitySignature,
      unreadOnly: false
    });
    const newKey = forumQueryKeys.notificationList({ source: 'all', identityKey: ':', unreadOnly: false });
    appQueryClient.setQueryData(oldKey, 'old-owner');
    appQueryClient.setQueryData(newKey, 'new-owner');
    const canceledKeys: (readonly unknown[])[] = [];
    const cancelQueries = jest.spyOn(appQueryClient, 'cancelQueries').mockImplementation(async (filters = {}) => {
      canceledKeys.push(
        ...appQueryClient
          .getQueryCache()
          .findAll(filters)
          .map((query) => query.queryKey)
      );
    });

    try {
      enabledNotificationSources = [];
      await act(async () => {
        await hook.rerender({});
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(cancelQueries).toHaveBeenCalled();
      expect(canceledKeys).toContainEqual(oldKey);
      expect(canceledKeys).not.toContainEqual(newKey);
      expect(appQueryClient.getQueryData(newKey)).toBe('new-owner');
      await settleStartedRuntimeTasks();
    } finally {
      cancelQueries.mockRestore();
    }
  });

  it('updates source presentation order without canceling queries, probing, or resyncing background work', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    stored.sources.linuxdo.identityKey = 'linuxdo:84';
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    let enabledNotificationSources: readonly NotificationSource[] = ['nodeseek', 'linuxdo'];
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekAndLinuxDoSessions()
          ),
          enabledNotificationSources
        }),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.activeSources).toEqual(['nodeseek', 'linuxdo']));
    await waitFor(() => expect(syncNotificationBackgroundRegistration).toHaveBeenCalled());
    await settleStartedRuntimeTasks(false);
    const cancelQueries = jest.spyOn(appQueryClient, 'cancelQueries');
    const removeQueries = jest.spyOn(appQueryClient, 'removeQueries');
    const dismissCount = jest.mocked(dismissSourceNotification).mock.calls.length;
    const workerCount = jest.mocked(runNotificationBackgroundWorker).mock.calls.length;
    const registrationCount = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;

    enabledNotificationSources = ['linuxdo', 'nodeseek'];
    await act(async () => hook.rerender({}));

    expect(hook.result.current.enabledNotificationSources).toEqual(['linuxdo', 'nodeseek']);
    expect(hook.result.current.activeSources).toEqual(['linuxdo', 'nodeseek']);
    expect(cancelQueries).not.toHaveBeenCalled();
    expect(removeQueries).not.toHaveBeenCalled();
    expect(dismissSourceNotification).toHaveBeenCalledTimes(dismissCount);
    expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(workerCount);
    expect(syncNotificationBackgroundRegistration).toHaveBeenCalledTimes(registrationCount);
    cancelQueries.mockRestore();
    removeQueries.mockRestore();
    await settleStartedRuntimeTasks();
  });

  it('reads only the newly added source without rereading a stable sibling', async () => {
    useSnapshotClock();
    const stored = defaultNotificationState();
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    stored.sources.linuxdo.identityKey = 'linuxdo:84';
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    const fetcher = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return new Response(
        JSON.stringify(
          url.includes('nodeseek')
            ? { atMe: 0, reply: 1, message: 0 }
            : { current_user: { username: 'bob', grouped_unread_notifications: { 2: 2 } } }
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    let enabledNotificationSources: readonly NotificationSource[] = ['nodeseek'];
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekAndLinuxDoSessions()
          ),
          appActive: true,
          enabledNotificationSources,
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.unreadTotal).toBe(1));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await settleStartedRuntimeTasks(false);
    enabledNotificationSources = ['nodeseek', 'linuxdo'];
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(hook.result.current.activeSources).toContain('linuxdo'));
    await waitFor(() => expect(hook.result.current.unreadTotal).toBe(3));

    expect(fetcher).toHaveBeenCalledTimes(2);
    await settleStartedRuntimeTasks();
  });

  it('runs one source read and one persistence per ready, resume, and explicit refresh event', async () => {
    useSnapshotClock();
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    stored.sources.nodeseek.intentEnabled = true;
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const fetcher = jest.fn(
      async () =>
        new Response(JSON.stringify({ atMe: 0, reply: 1, message: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    let appActive = true;
    let remoteReady = false;
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed'),
            ['nodeseek']
          ),
          appActive,
          fetcher,
          remoteReady
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(hook.result.current.activeSources).toEqual(['nodeseek']));
    expect(fetcher).not.toHaveBeenCalled();

    remoteReady = true;
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1));
    await act(async () => hook.rerender({}));
    expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1);

    appActive = false;
    await act(async () => hook.rerender({}));
    appActive = true;
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(2));

    await act(async () => hook.result.current.refreshSnapshots());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(3));
    await settleStartedRuntimeTasks();
  });

  it('persists the first fresh snapshot after remount without replaying the cached delivery', async () => {
    useSnapshotClock();
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = { ...stored.sources.nodeseek, identityKey: 'nodeseek:42', intentEnabled: true };
    let persisted = JSON.stringify(stored);
    const freshWrite = Promise.withResolvers<void>();
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      if (JSON.parse(value).sources.nodeseek.unreadCount === 7) await freshWrite.promise;
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const fresh = Promise.withResolvers<Response>();
    const unread = (total: number) => Response.json({ atMe: total, reply: 0, message: 0 });
    const fetcher = jest.fn<Promise<Response>, []>().mockResolvedValueOnce(unread(2)).mockReturnValue(fresh.promise);
    const options = {
      ...runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek']),
      appActive: true,
      fetcher
    };
    const mount = () => renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    const original = await mount();
    try {
      await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1));
      await original.unmount();
      const replacement = await mount();
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await settleStartedRuntimeTasks(false);
      const writesWhileFetching = jest.mocked(recordNotificationSnapshot).mock.calls.length;
      const scansWhileFetching = jest.mocked(runNotificationBackgroundWorker).mock.calls.length;
      await act(async () => fresh.resolve(unread(7)));
      await waitFor(() => expect(replacement.result.current.unreadTotal).toBe(7));
      await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));
      expect(replacement.result.current.state.sources.nodeseek.unreadCount).toBe(2);
      expect(JSON.parse(persisted).sources.nodeseek.unreadCount).toBe(2);
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1);
      await act(async () => freshWrite.resolve());
      await settleStartedRuntimeTasks(false);
      expect(replacement.result.current.state.sources.nodeseek.unreadCount).toBe(7);
      expect({
        writesWhileFetching,
        scansWhileFetching,
        storedUnread: (await loadNotificationState()).sources.nodeseek.unreadCount,
        persistedCounts: jest.mocked(recordNotificationSnapshot).mock.calls.map((call) => call[2]),
        scans: jest.mocked(runNotificationBackgroundWorker).mock.calls.length
      }).toEqual({ writesWhileFetching: 1, scansWhileFetching: 1, storedUnread: 7, persistedCounts: [2, 7], scans: 2 });
    } finally {
      await act(async () => {
        fresh.resolve(unread(7));
        freshWrite.resolve();
      });
      await settleStartedRuntimeTasks();
    }
  });

  it('drops a late unread result after the same account starts a new session', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    let sessionEpochs = initialForumSessionEpochs;
    let sessions = nodeSeekSessions('confirmed');
    const oldResponse = Promise.withResolvers<Response>();
    const newResponse = Promise.withResolvers<Response>();
    const response = (atMe: number) => Response.json({ atMe, reply: 0, message: 0 });
    const fetcher = jest
      .fn<Promise<Response>, []>()
      .mockImplementationOnce(() => oldResponse.promise)
      .mockImplementation(() => newResponse.promise);
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(undefined, sessions, ['nodeseek']),
          appActive: true,
          fetcher,
          sessionEpochs
        }),
      { wrapper: QueryTestWrapper }
    );
    const persistedUnread = () => JSON.parse(persisted).sources.nodeseek.unreadCount;
    try {
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      sessionEpochs = { ...sessionEpochs, nodeseek: initialForumSessionEpochs.nodeseek + 1 };
      sessions = nodeSeekSessions('confirmed');
      await act(async () => hook.rerender({}));
      await act(async () => oldResponse.resolve(response(97)));
      await settleStartedRuntimeTasks(false);
      expect({ badge: hook.result.current.unreadTotal, stored: persistedUnread() }).toEqual({
        badge: 0,
        stored: undefined
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await act(async () => newResponse.resolve(response(2)));
      await waitFor(() => expect(persistedUnread()).toBe(2));
      expect(hook.result.current.unreadTotal).toBe(2);
      expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1);

      const nextResponse = Promise.withResolvers<Response>();
      fetcher.mockImplementationOnce(() => nextResponse.promise);
      sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
      await act(async () => hook.rerender({}));
      try {
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
        expect(hook.result.current.unreadTotal).toBe(2);
      } finally {
        await act(async () => nextResponse.resolve(response(2)));
      }
    } finally {
      oldResponse.resolve(response(97));
      newResponse.resolve(response(2));
      await settleStartedRuntimeTasks();
    }
  });

  it.each(['identity', 'epoch', 'background', 'resume', 'source-disabled', 'source-reenabled', 'unmount'] as const)(
    'does not resume a snapshot refresh after %s changes during cancellation',
    async (change) => {
      useSnapshotClock();
      const stored = defaultNotificationState();
      stored.sources.nodeseek.identityKey = 'nodeseek:42';
      let persisted = JSON.stringify(stored);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
      let sessions = nodeSeekSessions('confirmed');
      let enabledNotificationSources: readonly NotificationSource[] = ['nodeseek'];
      let appActive = true;
      let sessionEpochs = initialForumSessionEpochs;
      const fetcher = jest.fn(async () => new Response(JSON.stringify({ atMe: 0, reply: 0, message: 0 })));
      const hook = await renderHook(
        () =>
          useNotificationsRuntime({
            ...runtimeOptions(undefined, sessions, enabledNotificationSources),
            appActive,
            fetcher,
            sessionEpochs
          }),
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1));
      await settleStartedRuntimeTasks(false);
      await waitFor(() => expect(hook.result.current.state.sources.nodeseek.identityKey).toBe('nodeseek:42'));
      const snapshotKey = forumQueryKeys.notificationSnapshot({
        source: 'nodeseek',
        identityKey: 'nodeseek:42',
        sessionEpoch: initialForumSessionEpochs.nodeseek
      });
      const previousSnapshot = appQueryClient.getQueryState(snapshotKey);
      const otherRead = Promise.withResolvers<string>();
      const otherSignals: AbortSignal[] = [];
      const otherQueries = [
        forumQueryKeys.notificationList({ source: 'nodeseek', identityKey: 'nodeseek:42', unreadOnly: false }),
        forumQueryKeys.notificationDetail({
          source: 'nodeseek',
          identityKey: 'nodeseek:42',
          notificationId: 'conversation:9',
          sessionEpoch: 0
        })
      ].map((queryKey) =>
        appQueryClient
          .fetchQuery({
            queryKey,
            queryFn: ({ signal }) => {
              otherSignals.push(signal);
              return otherRead.promise;
            }
          })
          .catch(() => undefined)
      );
      let snapshotCanceled = false;
      const resume = Promise.withResolvers<void>();
      const cancelQueries = appQueryClient.cancelQueries.bind(appQueryClient);
      const cancel = jest.spyOn(appQueryClient, 'cancelQueries').mockImplementationOnce(async (filters, options) => {
        await cancelQueries(filters, options);
        snapshotCanceled = true;
        await resume.promise;
      });
      let refresh: ReturnType<typeof hook.result.current.refreshSnapshots> | undefined;
      try {
        await act(async () => {
          refresh = hook.result.current.refreshSnapshots();
        });
        await waitFor(() => expect(snapshotCanceled).toBe(true));
        expect(cancel.mock.calls[0]?.[0]).toEqual({ queryKey: snapshotKey, exact: true });
        expect(otherSignals).toHaveLength(2);
        expect(otherSignals.every((signal) => !signal.aborted)).toBe(true);
        if (change === 'unmount') await hook.unmount();
        else {
          if (change === 'identity') sessions = nodeSeekSessions('confirmed', '84');
          if (change === 'epoch') sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
          if (change === 'background' || change === 'resume') appActive = false;
          if (change === 'source-disabled' || change === 'source-reenabled') enabledNotificationSources = [];
          await act(async () => hook.rerender({}));
          await settleStartedRuntimeTasks(false);
          if (change === 'source-reenabled' || change === 'resume') {
            if (change === 'source-reenabled') enabledNotificationSources = ['nodeseek'];
            else appActive = true;
            await act(async () => hook.rerender({}));
            await settleStartedRuntimeTasks(false);
          }
        }
        const readsBeforeResume = fetcher.mock.calls.length;
        await act(async () => {
          resume.resolve();
          await refresh;
        });
        expect(fetcher).toHaveBeenCalledTimes(readsBeforeResume);
        if (change === 'identity')
          expect(appQueryClient.getQueryState(snapshotKey)).toMatchObject({
            status: 'success',
            dataUpdatedAt: previousSnapshot?.dataUpdatedAt
          });
        if (change === 'source-disabled') expect(appQueryClient.getQueryState(snapshotKey)).toBeUndefined();
      } finally {
        await act(async () => {
          resume.resolve();
          await refresh;
          otherRead.resolve('complete');
          await Promise.all(otherQueries);
        });
        cancel.mockRestore();
        await settleStartedRuntimeTasks();
      }
    }
  );

  it('does not replay a cached snapshot when an identity returns before its refetch completes', async () => {
    useSnapshotClock();
    const stored = defaultNotificationState();
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    let blockNextFetch = false;
    let releaseReturningIdentity: (() => void) | undefined;
    const response = () =>
      new Response(JSON.stringify({ atMe: 0, reply: 1, message: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const fetcher = jest.fn(async () => {
      if (blockNextFetch) {
        blockNextFetch = false;
        await new Promise<void>((resolve) => {
          releaseReturningIdentity = resolve;
        });
      }
      return response();
    });
    let sessions = nodeSeekSessions('confirmed', '42');
    let remoteReady = false;
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            sessions,
            ['nodeseek']
          ),
          appActive: true,
          fetcher,
          remoteReady
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(hook.result.current.activeSources).toEqual(['nodeseek']));
    remoteReady = true;
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1));
    sessions = nodeSeekSessions('confirmed', '84');
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));

    const previousFetchCount = fetcher.mock.calls.length;
    blockNextFetch = true;
    sessions = nodeSeekSessions('confirmed', '42');
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(previousFetchCount + 1));
    expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2);

    await act(async () => releaseReturningIdentity?.());
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(3));
    await settleStartedRuntimeTasks();
  });

  it('waits for identity reset before reading and persisting its first snapshot', async () => {
    useSnapshotClock();
    const stored = defaultNotificationState();
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    let fetchCount = 0;
    const fetcher = jest.fn(async () => {
      fetchCount += 1;
      const total = fetchCount === 1 ? 1 : 5;
      return new Response(JSON.stringify({ atMe: 0, reply: total, message: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });
    let sessions = nodeSeekSessions('confirmed', '42');
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            sessions,
            ['nodeseek']
          ),
          appActive: true,
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1));
    let releaseDismissal!: () => void;
    const dismissalBlocked = new Promise<void>((resolve) => {
      releaseDismissal = resolve;
    });
    let dismissalStarted!: () => void;
    const dismissalDidStart = new Promise<void>((resolve) => {
      dismissalStarted = resolve;
    });
    jest.mocked(dismissSourceNotification).mockImplementationOnce(async () => {
      dismissalStarted();
      await dismissalBlocked;
    });

    sessions = nodeSeekSessions('confirmed', '84');
    await act(async () => hook.rerender({}));
    await dismissalDidStart;
    await act(async () => Promise.resolve());

    expect(fetcher).toHaveBeenCalledTimes(1);
    releaseDismissal();
    await act(async () => dismissalBlocked);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(JSON.parse(persisted).sources.nodeseek).toEqual(
        expect.objectContaining({
          identityKey: 'nodeseek:84',
          unreadCount: 5
        })
      )
    );
    await settleStartedRuntimeTasks();
  });

  it('keeps a rapidly re-enabled source operationally paused until its disable cleanup finishes', async () => {
    useSnapshotClock();
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      ...stored.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:old'],
      unreadCount: 4,
      notificationIdentifier: 'node-digest'
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const fetcher = jest.fn(
      async () =>
        new Response(JSON.stringify({ atMe: 0, reply: 1, message: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    let enabledNotificationSources: readonly NotificationSource[] = ['nodeseek'];
    let committedNotificationSources = enabledNotificationSources;
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed')
          ),
          appActive: true,
          enabledNotificationSources,
          committedNotificationSources: { enabled: committedNotificationSources, disableCounts: {} },
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalled());
    const firstWorker = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
    fetcher.mockClear();
    jest.mocked(runNotificationBackgroundWorker).mockClear();
    jest.mocked(syncNotificationBackgroundRegistration).mockClear();

    let finishDismiss!: () => void;
    const dismissPending = new Promise<void>((resolve) => {
      finishDismiss = resolve;
    });
    jest.mocked(dismissSourceNotification).mockImplementation(async (source) => {
      if (source === 'nodeseek') await dismissPending;
    });

    enabledNotificationSources = [];
    await act(async () => hook.rerender({}));
    expect(hook.result.current.activeSources).not.toContain('nodeseek');
    await expect(firstWorker.sourceAllowed('nodeseek')).resolves.toBe(true);
    await expect(firstWorker.privateAccessAllowed!('nodeseek', 'nodeseek:42')).resolves.toBe(false);
    expect(dismissSourceNotification).not.toHaveBeenCalledWith('nodeseek', 'node-digest', 'nodeseek:42');
    committedNotificationSources = [];
    await act(async () => hook.rerender({}));
    expect(hook.result.current.unreadTotal).toBe(0);
    await waitFor(() =>
      expect(dismissSourceNotification).toHaveBeenCalledWith('nodeseek', 'node-digest', 'nodeseek:42')
    );
    await expect(firstWorker.sourceAllowed('nodeseek')).resolves.toBe(false);
    expect(hook.result.current.activeSources).not.toContain('nodeseek');

    enabledNotificationSources = ['nodeseek'];
    committedNotificationSources = enabledNotificationSources;
    await act(async () => hook.rerender({}));

    expect(hook.result.current.activeSources).not.toContain('nodeseek');
    expect(fetcher).not.toHaveBeenCalled();
    expect(runNotificationBackgroundWorker).not.toHaveBeenCalled();

    await act(async () => finishDismiss());
    await settleStartedRuntimeTasks(false);
    await waitFor(() => expect(hook.result.current.activeSources).toContain('nodeseek'));
    await waitFor(() => expect(hook.result.current.state.sources.nodeseek.deliveredIds).toEqual([]));
    await settleStartedRuntimeTasks();
  });

  it.each([
    { userId: '42', settingsReady: true },
    { userId: '84', settingsReady: true },
    { userId: '42', settingsReady: false }
  ])(
    'hands pending content-source cleanup to a replacement runtime (user $userId, settings ready $settingsReady)',
    async ({ userId, settingsReady }) => {
      useSnapshotClock();
      const initial = defaultNotificationState();
      initial.hasOptedIn = true;
      initial.globalEnabled = true;
      initial.sources.nodeseek = {
        intentEnabled: true,
        identityKey: 'nodeseek:42',
        baselineReady: true,
        deliveredIds: ['reply:old'],
        unreadCount: 3,
        notificationIdentifier: 'old-digest'
      };
      let persisted = JSON.stringify(initial);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
      const all = ['nodeseek', 'linuxdo', 'yaohuo'] as const;
      let enabled: readonly NotificationSource[] = all;
      const dismissal = Promise.withResolvers<void>();
      jest.mocked(dismissSourceNotification).mockImplementationOnce(() => dismissal.promise);
      const oldOptions = runtimeOptions(undefined, nodeSeekSessions('confirmed', '42'));
      const old = await renderHook(
        () =>
          useNotificationsRuntime({
            ...oldOptions,
            enabledNotificationSources: enabled,
            committedNotificationSources: { enabled, disableCounts: {} }
          }),
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(old.result.current.ready).toBe(true));
        enabled = ['linuxdo', 'yaohuo'];
        await act(async () => old.rerender({}));
        await waitFor(() =>
          expect(dismissSourceNotification).toHaveBeenCalledWith('nodeseek', 'old-digest', 'nodeseek:42')
        );
        await old.unmount();

        const identity = `nodeseek:${userId}`;
        if (userId === '84') {
          const switched = await resetNotificationSourceIdentity('nodeseek', identity);
          const scope = readNotificationDeliveryScope(switched, 'nodeseek')!;
          expect(
            (
              await recordNotificationDelivery('nodeseek', scope, ['reply:new-account'], {
                lastSuccessAt: '2026-11-30'
              })
            ).committed
          ).toBe(true);
        }
        const options = runtimeOptions(undefined, nodeSeekSessions('confirmed', userId), all);
        const fetcher = jest.fn(
          async () =>
            new Response(JSON.stringify({ atMe: 0, reply: 7, message: 0 }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
        );
        let contentSourcesReady = settingsReady;
        const replacement = await renderHook(
          () =>
            useNotificationsRuntime({
              ...options,
              contentSourcesReady,
              committedNotificationSources: { enabled: all, disableCounts: {} },
              appActive: true,
              fetcher
            }),
          { wrapper: QueryTestWrapper }
        );
        await waitFor(() => expect(replacement.result.current.state.sources.nodeseek.identityKey).toBe(identity));
        expect(replacement.result.current.ready).toBe(settingsReady);
        expect(replacement.result.current.activeSources).not.toContain('nodeseek');
        expect(replacement.result.current.unreadTotal).toBe(0);
        expect(fetcher).not.toHaveBeenCalled();

        await act(async () => dismissal.resolve());
        await settleStartedRuntimeTasks(false);
        if (!contentSourcesReady) {
          contentSourcesReady = true;
          await act(async () => replacement.rerender({}));
        }
        await waitFor(() => expect(replacement.result.current.unreadTotal).toBe(7));
        await waitFor(() => expect(replacement.result.current.state.sources.nodeseek.deliveryGeneration).toBe(1));
        await waitFor(async () =>
          expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
            identityKey: identity,
            deliveryGeneration: 1,
            unreadCount: 7,
            deliveredIds: userId === '84' ? ['reply:new-account'] : []
          })
        );
        expect(
          jest.mocked(clearNotificationSourceForContentDisable).mock.calls.filter(([site]) => site === 'nodeseek')
        ).toHaveLength(1);
      } finally {
        await act(async () => dismissal.resolve());
        await settleStartedRuntimeTasks();
      }
    }
  );

  it('preserves a newer source preference while the post-cleanup store read is pending', async () => {
    const store = jest.requireActual<typeof import('@/platform/notifications/notificationStore')>(
      '@/platform/notifications/notificationStore'
    );
    const initial = defaultNotificationState();
    initial.globalEnabled = true;
    initial.hasOptedIn = true;
    initial.sources.nodeseek = { ...initial.sources.nodeseek, identityKey: 'nodeseek:42', intentEnabled: true };
    let persisted = JSON.stringify(initial);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const options = runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek', 'linuxdo', 'yaohuo']);
    const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    const release = Promise.withResolvers<void>();
    const reading = jest.fn();
    try {
      await waitFor(() => expect(hook.result.current.ready).toBe(true));
      jest.mocked(loadNotificationState).mockImplementationOnce(async () => {
        const saved = await store.loadNotificationState();
        reading();
        await release.promise;
        return saved;
      });
      await act(async () => {
        const registry = sourceLifecycle.notificationSourceLifecycles;
        registry.markCleaning(['nodeseek']);
        await registry.runCleanup('nodeseek', async () => {
          await store.clearNotificationSourceForContentDisable('nodeseek', {
            identityKey: 'nodeseek:42',
            deliveryGeneration: 0
          });
        }).operation;
      });
      await waitFor(() => expect(reading).toHaveBeenCalled());
      await act(async () => hook.result.current.setSourceEnabled('nodeseek', false));
      expect(hook.result.current.state.sources.nodeseek.deliveryGeneration).toBe(2);
      await act(async () => release.resolve());
      await settleStartedRuntimeTasks(false);
      expect(hook.result.current.state.sources.nodeseek).toMatchObject({ intentEnabled: false, deliveryGeneration: 2 });
    } finally {
      await act(async () => release.resolve());
      await settleStartedRuntimeTasks();
    }
  });

  it.each([1, 2])('can recover from %i failures to clean a disabled source', async (failures) => {
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek.intentEnabled = true;
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    stored.sources.nodeseek.notificationIdentifier = 'old-android-id';
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    let enabledNotificationSources: readonly NotificationSource[] = ['nodeseek'];
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed')
          ),
          enabledNotificationSources
        }),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.activeSources).toContain('nodeseek'));

    const dismiss = jest.mocked(dismissSourceNotification).mockResolvedValue(undefined);
    for (let attempt = 0; attempt < failures; attempt++) {
      dismiss.mockRejectedValueOnce(new Error('dismiss failed'));
    }
    enabledNotificationSources = [];
    await act(async () => hook.rerender({}));
    await settleStartedRuntimeTasks(false);

    const failedDismissIndex = jest
      .mocked(dismissSourceNotification)
      .mock.calls.findIndex(([source]) => source === 'nodeseek');
    expect(failedDismissIndex).toBeGreaterThanOrEqual(0);
    await expect(jest.mocked(dismissSourceNotification).mock.results[failedDismissIndex]!.value).rejects.toThrow(
      'dismiss failed'
    );
    expect(hook.result.current.activeSources).not.toContain('nodeseek');
    expect(hook.result.current.state.sources.nodeseek.notificationIdentifier).toBe('old-android-id');

    enabledNotificationSources = ['nodeseek'];
    await act(async () => hook.rerender({}));
    await settleStartedRuntimeTasks(false);

    await waitFor(() =>
      expect(
        jest.mocked(dismissSourceNotification).mock.calls.filter(([source]) => source === 'nodeseek')
      ).toHaveLength(2)
    );
    if (failures === 2) {
      expect(hook.result.current.activeSources).not.toContain('nodeseek');
      const failure = hook.result.current.sourceCleanupFailures?.nodeseek;
      expect(failure?.message).toContain('系统通知');
      let retry!: Promise<void>;
      await act(async () => {
        retry = failure!.retry();
      });
      await settleStartedRuntimeTasks(false);
      await retry;
      expect(dismiss.mock.calls.filter(([source]) => source === 'nodeseek')).toHaveLength(3);
      await act(async () => failure!.retry());
      expect(dismiss.mock.calls.filter(([source]) => source === 'nodeseek')).toHaveLength(3);
    }
    await waitFor(() => expect(hook.result.current.activeSources).toContain('nodeseek'));
    expect(dismissSourceNotification).toHaveBeenLastCalledWith('nodeseek', 'old-android-id', 'nodeseek:42');
    expect(hook.result.current.state.sources.nodeseek.notificationIdentifier).toBeUndefined();
    expect(hook.result.current.sourceCleanupFailures?.nodeseek).toBeUndefined();
    await settleStartedRuntimeTasks();
  });

  it('keeps stored unread state without showing a native foreground toast', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek.unreadCount = 1;
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);

    try {
      const hook = await renderHook(
        () =>
          useNotificationsRuntime({
            ...runtimeOptions(),
            enabledNotificationSources: ['nodeseek']
          }),
        { wrapper: QueryTestWrapper }
      );

      await waitFor(() => expect(hook.result.current.unreadTotal).toBe(1));
      expect(toast).not.toHaveBeenCalled();
      await settleStartedRuntimeTasks();
    } finally {
      toast.mockRestore();
    }
  });

  it('retains an authoritative unread hint across a read-only scan, remount and failed snapshots', async () => {
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.sources.nodeseek = {
      ...stored.sources.nodeseek,
      identityKey: 'nodeseek:42',
      intentEnabled: true,
      baselineReady: true,
      unreadCount: 1
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const worker = jest.requireActual<typeof import('@/platform/notifications/notificationWorker')>(
      '@/platform/notifications/notificationWorker'
    ).runNotificationBackgroundWorker;
    await worker({
      sources: ['nodeseek'],
      sourceAllowed: () => true,
      network: {
        restoreProxy: async () => undefined,
        probeAccess: async () => ({ identityKey: 'nodeseek:42', userId: '42' }),
        listPage: async () => ({
          quality: 'complete' as const,
          items: Array.from({ length: 20 }, (_, index) => ({
            source: 'nodeseek' as const,
            id: `read-${index}`,
            kind: 'reply' as const,
            actor: { name: 'fixture' },
            title: 'read sample',
            createdAt: null,
            unread: false,
            target: { type: 'information' as const }
          })),
          cursor: null,
          hasMore: false
        })
      },
      store: {
        load: loadNotificationState,
        record: recordNotificationDelivery,
        clearForContentDisable: clearNotificationSourceForContentDisable
      },
      system: {
        permissionGranted: async () => true,
        reconcileDigests: async () => undefined,
        presentDigest: async (_source, _digest, identifier) => identifier,
        dismissDigest: async () => undefined
      }
    });
    expect((await loadNotificationState()).sources.nodeseek.unreadCount).toBe(1);
    for (let mount = 0; mount < 2; mount += 1) {
      appQueryClient.clear();
      const hook = await renderHook(
        () =>
          useNotificationsRuntime({
            ...runtimeOptions(
              jest.fn(() => true),
              nodeSeekAndLinuxDoSessions(),
              ['nodeseek']
            ),
            appActive: true,
            fetcher: async () => new Response('snapshot unavailable', { status: 503 })
          }),
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() =>
        expect(
          appQueryClient.getQueryState(
            forumQueryKeys.notificationSnapshot({
              source: 'nodeseek',
              identityKey: 'nodeseek:42',
              sessionEpoch: initialForumSessionEpochs.nodeseek
            })
          )
        ).toMatchObject({ status: 'error', fetchStatus: 'idle' })
      );
      expect(hook.result.current.unreadTotal).toBe(1);
      await hook.unmount();
      await settleStartedRuntimeTasks();
    }
    expect(JSON.parse(persisted).sources.nodeseek.unreadCount).toBe(1);
  });

  it('keeps identity keys stable when the session container changes without an identity change', async () => {
    let sessions = projectTestAccountSessions(createSiteSessionStates());
    const hook = await renderHook(
      () =>
        useNotificationsRuntime(
          runtimeOptions(
            jest.fn(() => true),
            sessions
          )
        ),
      { wrapper: QueryTestWrapper }
    );
    const firstIdentityKeys = hook.result.current.identityKeys;

    sessions = projectTestAccountSessions(createSiteSessionStates());
    await hook.rerender({});

    expect(hook.result.current.identityKeys).toBe(firstIdentityKeys);
    await settleStartedRuntimeTasks();
  });

  it('opens a warm Android notification response once and clears it', async () => {
    const openSource = jest.fn(() => true);
    await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(openSource),
          enabledNotificationSources: ['nodeseek']
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalledTimes(1));
    const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
    const response = notificationResponse('nodeseek', 'warm-nodeseek', 1);

    await act(async () => {
      listener(response);
      listener(response);
    });

    expect(openSource).toHaveBeenCalledTimes(1);
    expect(openSource).toHaveBeenCalledWith('nodeseek');
    await waitFor(() => expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1));
    await settleStartedRuntimeTasks();
  });

  it('opens a cold Android notification response once and clears duplicate delivery', async () => {
    const response = notificationResponse('linuxdo', 'cold-linuxdo', 2);
    jest.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
    const openSource = jest.fn(() => true);
    await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(openSource),
          enabledNotificationSources: ['linuxdo']
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(openSource).toHaveBeenCalledWith('linuxdo'));
    const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
    await act(async () => listener(response));

    expect(openSource).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1));
    await settleStartedRuntimeTasks();
  });

  it.each([true, false])(
    'keeps the latest cold tap when queued events and a new tap interleave (early echo: %s)',
    async (earlyEcho) => {
      const cold = notificationResponse('linuxdo', 'cold-summary', 2);
      const older = notificationResponse('nodeseek', 'other-summary', 1);
      const fresh = notificationResponse('nodeseek', 'other-summary', 3);
      let latest: Notifications.NotificationResponse | null = cold;
      jest.mocked(Notifications.getLastNotificationResponse).mockImplementation(() => latest);
      jest.mocked(Notifications.clearLastNotificationResponse).mockImplementation(() => {
        latest = null;
      });
      const openSource = jest.fn(() => true);
      await renderHook(() => useNotificationsRuntime(runtimeOptions(openSource, undefined, ['linuxdo', 'nodeseek'])), {
        wrapper: QueryTestWrapper
      });
      await waitFor(() => expect(openSource).toHaveBeenCalledWith('linuxdo'));
      const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
      await act(async () => {
        // Expo stored the cold tap before these older JS events ran, and JS has already cleared that slot.
        listener(older);
        if (earlyEcho) listener(cold);
      });
      expect(openSource.mock.calls).toEqual([['linuxdo']]);
      await act(async () => {
        latest = fresh;
        listener(fresh);
        listener(cold);
        listener(fresh);
      });
      expect(openSource.mock.calls).toEqual([['linuxdo'], ['nodeseek']]);
      await act(async () => {
        latest = notificationResponse('linuxdo', 'cold-summary', 1);
        listener(latest);
      });
      expect(openSource.mock.calls).toEqual([['linuxdo'], ['nodeseek'], ['linuxdo']]);
      expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(3);
      await settleStartedRuntimeTasks();
    }
  );

  it('opens distinct posts of the same digest slot at the same millisecond and deduplicates each echo', async () => {
    const slot = 'wz-message-linuxdo-0';
    const first = notificationResponse('linuxdo', slot, 1234, '1a6f339a-2513-4bd8-822a-04f577149174');
    const second = notificationResponse('linuxdo', slot, 1234, 'e154a117-8177-486f-8108-087aaa747227');
    let latest: Notifications.NotificationResponse | null = first;
    jest.mocked(Notifications.getLastNotificationResponse).mockImplementation(() => latest);
    jest.mocked(Notifications.clearLastNotificationResponse).mockImplementation(() => {
      latest = null;
    });
    const openSource = jest.fn(() => true);
    await renderHook(() => useNotificationsRuntime(runtimeOptions(openSource, undefined, ['linuxdo'])), {
      wrapper: QueryTestWrapper
    });
    await waitFor(() => expect(openSource).toHaveBeenCalledTimes(1));
    const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
    await act(async () => {
      latest = second;
      listener(second);
      listener(first);
      listener(second);
    });
    expect(openSource.mock.calls).toEqual([['linuxdo'], ['linuxdo']]);
    await settleStartedRuntimeTasks();
  });

  it.each(['warm', 'cold'] as const)(
    'clears a %s response for a disabled content source without opening it',
    async (kind) => {
      const response = notificationResponse('nodeseek', `${kind}-disabled`, 3);
      if (kind === 'cold') jest.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
      const openSource = jest.fn(() => true);

      await renderHook(
        () =>
          useNotificationsRuntime({
            ...runtimeOptions(openSource),
            enabledNotificationSources: ['linuxdo']
          }),
        { wrapper: QueryTestWrapper }
      );

      await waitFor(() => expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalledTimes(1));
      if (kind === 'warm') {
        const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
        await act(async () => listener(response));
      }

      await waitFor(() => expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1));
      expect(openSource).not.toHaveBeenCalled();
      await settleStartedRuntimeTasks();
    }
  );

  it('drops a deferred notification response when its source is disabled before navigation becomes ready', async () => {
    const openSource = jest.fn(() => false);
    let enabledNotificationSources: readonly NotificationSource[] = ['nodeseek'];
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(openSource),
          enabledNotificationSources
        }),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalledTimes(1));
    const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
    await act(async () => listener(notificationResponse('nodeseek', 'deferred-disabled', 4)));
    expect(openSource).toHaveBeenCalledTimes(1);

    enabledNotificationSources = [];
    await act(async () => hook.rerender({}));
    await act(async () => hook.result.current.onNavigationReady());
    expect(openSource).toHaveBeenCalledTimes(1);

    enabledNotificationSources = ['nodeseek'];
    await act(async () => hook.rerender({}));
    await act(async () => hook.result.current.onNavigationReady());
    expect(openSource).toHaveBeenCalledTimes(1);
    await settleStartedRuntimeTasks();
  });

  it.each(['new-response', 'navigation-error', 'unmount'] as const)(
    'retires a queued response after %s',
    async (completion) => {
      const openSource = jest.fn(() => true).mockReturnValueOnce(false);
      const hook = await renderHook(
        () => useNotificationsRuntime(runtimeOptions(openSource, undefined, ['nodeseek'])),
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalledTimes(1));
        const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
        await act(async () => listener(notificationResponse('nodeseek', 'queued', 1)));
        const onReady = hook.result.current.onNavigationReady;
        if (completion === 'new-response') {
          await act(async () => listener(notificationResponse('nodeseek', 'new-opened', 2)));
        } else if (completion === 'navigation-error') {
          openSource.mockImplementationOnce(() => {
            throw new Error('navigation failed');
          });
          expect(() => onReady()).toThrow('navigation failed');
        } else {
          await hook.unmount();
        }
        await act(async () => {
          onReady();
          onReady();
        });
        expect(openSource).toHaveBeenCalledTimes(completion === 'unmount' ? 1 : 2);
      } finally {
        await settleStartedRuntimeTasks();
      }
    }
  );

  it.each(['success', 'deferred', 'error'] as const)(
    'keeps a newer queued response when the previous navigation returns %s reentrantly',
    async (completion) => {
      const openSource = jest.fn(() => true).mockReturnValueOnce(false);
      const hook = await renderHook(
        () => useNotificationsRuntime(runtimeOptions(openSource, undefined, ['nodeseek', 'linuxdo'])),
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalledTimes(1));
        const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
        await act(async () => listener(notificationResponse('nodeseek', 'previous-queued', 1)));
        openSource.mockImplementationOnce(() => {
          openSource.mockReturnValueOnce(false);
          listener(notificationResponse('linuxdo', 'new-queued', 2));
          if (completion === 'error') throw new Error('previous navigation failed');
          return completion !== 'deferred';
        });
        if (completion === 'error') {
          expect(() => hook.result.current.onNavigationReady()).toThrow('previous navigation failed');
        } else {
          await act(async () => hook.result.current.onNavigationReady());
        }
        await act(async () => hook.result.current.onNavigationReady());
        await act(async () => hook.result.current.onNavigationReady());
        expect(openSource.mock.calls).toEqual([['nodeseek'], ['nodeseek'], ['linuxdo'], ['linuxdo']]);
      } finally {
        await settleStartedRuntimeTasks();
      }
    }
  );

  it.each(['opened', 'disabled', 'superseded', 'unmount', 'error'] as const)(
    'settles a queued notification response once when navigation is %s',
    async (completion) => {
      const openSource = jest.fn(() => false);
      let enabledNotificationSources: readonly NotificationSource[] = ['nodeseek'];
      const recordedEvents = captureDiagnosticEvents();
      try {
        const hook = await renderHook(
          () =>
            useNotificationsRuntime({
              ...runtimeOptions(openSource),
              enabledNotificationSources
            }),
          { wrapper: QueryTestWrapper }
        );
        await waitFor(() => expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalledTimes(1));
        const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
        await act(async () => listener(notificationResponse('nodeseek', 'PRIVATE_RESPONSE', 5)));
        const traceId = recordedEvents.find(
          (event) => event.operation === 'notification-response' && event.phase === 'intent'
        )?.traceId;
        expect(traceId).toEqual(expect.any(String));
        const finishes = () => recordedEvents.filter((event) => event.traceId === traceId && event.phase === 'finish');
        expect(finishes()).toEqual([]);
        if (completion === 'opened') {
          openSource.mockReturnValue(true);
          await act(async () => hook.result.current.onNavigationReady());
          await act(async () => hook.result.current.onNavigationReady());
          expect(openSource).toHaveBeenCalledTimes(2);
        } else if (completion === 'disabled') {
          enabledNotificationSources = [];
          await act(async () => hook.rerender({}));
          await act(async () => hook.result.current.onNavigationReady());
          expect(openSource).toHaveBeenCalledTimes(1);
        } else if (completion === 'superseded') {
          await act(async () => listener(notificationResponse('nodeseek', 'PRIVATE_NEW_RESPONSE', 6)));
        } else if (completion === 'error') {
          openSource.mockImplementation(() => {
            throw new Error('PRIVATE_NAVIGATION');
          });
          expect(() => hook.result.current.onNavigationReady()).toThrow('PRIVATE_NAVIGATION');
        }
        await settleStartedRuntimeTasks();
        expect(finishes()).toEqual([
          expect.objectContaining({
            outcome: completion === 'opened' ? 'success' : completion === 'error' ? 'failure' : 'canceled',
            ...(completion === 'opened'
              ? { state: 'open' }
              : {
                  reason:
                    completion === 'disabled'
                      ? 'source_disabled'
                      : completion === 'superseded'
                        ? 'superseded'
                        : completion === 'error'
                          ? 'unknown'
                          : 'canceled'
                })
          })
        ]);
        expect(JSON.stringify(recordedEvents)).not.toContain('PRIVATE_');
      } finally {
        await settleStartedRuntimeTasks();
        setDiagnosticWriter(null);
      }
    }
  );

  it('keeps first opt-in intent but leaves background disabled when Android permission is denied', async () => {
    const hook = await renderHook(() => useNotificationsRuntime(runtimeOptions()), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(hook.result.current.ready).toBe(true));

    await act(async () => {
      await hook.result.current.setGlobalEnabled(true);
    });

    expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state).toMatchObject({ globalEnabled: true, hasOptedIn: true });
    expect(hook.result.current.permission).toBe('denied');
    expect(hook.result.current.backgroundEnabled).toBe(false);
    expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(
      expect.objectContaining({ globalEnabled: true, hasOptedIn: true }),
      false,
      []
    );
    await settleStartedRuntimeTasks();
  });

  it.each(['granted', 'denied', 'native-error', 'native-error-after-probe-failure', 'storage-error'] as const)(
    'handles first Android notification opt-in for %s while keeping persisted intent and background reconciliation consistent',
    async (outcome) => {
      useSnapshotClock();
      const initial = defaultNotificationState();
      initial.sources.nodeseek.identityKey = 'nodeseek:42';
      let persisted = JSON.stringify(initial);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
      if (outcome === 'native-error-after-probe-failure') {
        jest.mocked(notificationPermissionGranted).mockRejectedValueOnce(new Error('startup probe failed'));
      } else {
        jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
      }

      const sessions =
        outcome === 'native-error-after-probe-failure'
          ? projectTestAccountSessions(createSiteSessionStates())
          : nodeSeekSessions('confirmed');
      const hook = await renderHook(
        () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(hook.result.current.ready).toBe(true));
        if (outcome === 'native-error-after-probe-failure') {
          await waitFor(() => expect(hook.result.current.permission).toBe('unavailable'));
        } else {
          await waitFor(() => expect(hook.result.current.permission).toBe('denied'));
        }
        jest.mocked(syncNotificationBackgroundRegistration).mockClear();
        jest.mocked(requestNotificationPermission).mockClear();

        if (outcome === 'granted') {
          jest.mocked(requestNotificationPermission).mockResolvedValueOnce(true);
        } else if (outcome === 'denied') {
          jest.mocked(requestNotificationPermission).mockResolvedValueOnce(false);
        } else if (outcome === 'native-error' || outcome === 'native-error-after-probe-failure') {
          jest
            .mocked(requestNotificationPermission)
            .mockRejectedValueOnce(new Error('native permission bridge failed'));
        } else {
          jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
        }

        if (outcome === 'storage-error') {
          await act(async () => {
            await expect(hook.result.current.setGlobalEnabled(true)).rejects.toThrow('disk full');
          });
          expect(requestNotificationPermission).not.toHaveBeenCalled();
          expect(hook.result.current.state).toMatchObject({ globalEnabled: false, hasOptedIn: false });
          expect(JSON.parse(persisted)).toMatchObject({ globalEnabled: false, hasOptedIn: false });
          return;
        }

        let enableOutcome: NotificationOperationOutcome | undefined;
        await act(async () => {
          enableOutcome = await hook.result.current.setGlobalEnabled(true);
        });

        expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
        const saved = JSON.parse(persisted);
        expect(saved).toMatchObject({
          globalEnabled: true,
          hasOptedIn: true,
          androidPermissionRequestStarted: true,
          sources: {
            nodeseek: expect.objectContaining({ intentEnabled: true }),
            linuxdo: expect.objectContaining({ intentEnabled: true }),
            yaohuo: expect.objectContaining({ intentEnabled: true })
          }
        });
        expect(hook.result.current.ready).toBe(true);

        if (outcome === 'granted') {
          expect(enableOutcome).toEqual({ status: 'completed', granted: true });
          expect(hook.result.current.permission).toBe('granted');
          expect(hook.result.current.initializationError).toBe('');
          expect(hook.result.current.backgroundEnabled).toBe(true);
          expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(
            expect.objectContaining({ globalEnabled: true, hasOptedIn: true, androidPermissionRequestStarted: true }),
            true,
            ['nodeseek']
          );
          return;
        }

        expect(enableOutcome).toEqual(
          outcome === 'denied' ? { status: 'completed', granted: false } : { status: 'permission-read-failed' }
        );
        expect(hook.result.current.backgroundEnabled).toBe(false);
        expect(syncNotificationBackgroundRegistration).toHaveBeenCalled();
        for (const call of jest.mocked(syncNotificationBackgroundRegistration).mock.calls) {
          expect(call[1]).toBe(false);
        }
        expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(
          expect.objectContaining({ globalEnabled: true, hasOptedIn: true }),
          false,
          outcome === 'native-error-after-probe-failure' ? [] : ['nodeseek']
        );

        if (outcome === 'denied') {
          expect(hook.result.current.permission).toBe('denied');
          expect(hook.result.current.initializationError).toBe('');
          return;
        }

        expect(hook.result.current.permission).toBe('unavailable');
        expect(hook.result.current.initializationError).toBe('系统通知权限读取失败，请重试；站内消息仍可使用。');

        // Repeatedly toggling must not re-trigger first-time authorization prompt.
        await act(async () => {
          await hook.result.current.setGlobalEnabled(false);
          await hook.result.current.setGlobalEnabled(true);
        });
        expect(requestNotificationPermission).toHaveBeenCalledTimes(1);

        // Retrying initialization re-reads permission and clears the error on success.
        jest.mocked(notificationPermissionGranted).mockResolvedValueOnce(true);
        await act(async () => {
          await hook.result.current.retryInitialization();
        });
        expect(hook.result.current.permission).toBe('granted');
        expect(hook.result.current.initializationError).toBe('');
        expect(hook.result.current.backgroundEnabled).toBe(outcome !== 'native-error-after-probe-failure');
      } finally {
        await settleStartedRuntimeTasks();
      }
    }
  );

  it.each(['after-unmount', 'while-superseded'] as const)(
    'does not let a replaced runtime instance revoke the new runtime background registration when its old permission request rejects (%s)',
    async (replacementMode) => {
      const initial = defaultNotificationState();
      initial.sources.nodeseek.identityKey = 'nodeseek:42';
      let persisted = JSON.stringify(initial);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });

      let taskRegistered = false;
      let trackingRevocations = false;
      let revocationsAfterNewRegistration = 0;
      jest
        .mocked(syncNotificationBackgroundRegistration)
        .mockImplementation(async (state, permissionGranted, eligibleSources) => {
          const shouldRun =
            state.globalEnabled &&
            permissionGranted &&
            eligibleSources.some((source) => state.sources[source].intentEnabled && state.sources[source].identityKey);
          if (trackingRevocations && taskRegistered && !shouldRun) {
            revocationsAfterNewRegistration += 1;
          }
          taskRegistered = shouldRun;
          return shouldRun;
        });

      const oldPermissionRequest = Promise.withResolvers<boolean>();
      jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
      jest.mocked(requestNotificationPermission).mockReturnValueOnce(oldPermissionRequest.promise);

      const sessions = nodeSeekSessions('confirmed');
      const oldHook = await renderHook(
        () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
        { wrapper: QueryTestWrapper }
      );
      let newHook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useNotificationsRuntime>, unknown>>> | null =
        null;
      try {
        await waitFor(() => expect(oldHook.result.current.ready).toBe(true));
        await waitFor(() => expect(oldHook.result.current.permission).toBe('denied'));

        let oldEnablePromise: Promise<NotificationOperationOutcome> | undefined;
        await act(async () => {
          oldEnablePromise = oldHook.result.current.setGlobalEnabled(true);
        });
        await waitFor(() => expect(requestNotificationPermission).toHaveBeenCalledTimes(1));

        if (replacementMode === 'after-unmount') {
          await oldHook.unmount();
        }

        // Fresh root runtime mounts with permission granted and registers the background task.
        jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
        newHook = await renderHook(
          () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
          { wrapper: QueryTestWrapper }
        );
        await waitFor(() => expect(newHook!.result.current.backgroundEnabled).toBe(true));
        await waitFor(() => expect(taskRegistered).toBe(true));

        trackingRevocations = true;
        const syncCallsBeforeOldRejection = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;

        // The stale permission request from the old runtime now throws/rejects.
        await act(async () => {
          oldPermissionRequest.reject(new Error('native permission bridge failed'));
          await expect(oldEnablePromise).resolves.toEqual({ status: 'invalidated' });
        });

        expect(revocationsAfterNewRegistration).toBe(0);
        expect(taskRegistered).toBe(true);
        expect(jest.mocked(syncNotificationBackgroundRegistration).mock.calls).toHaveLength(
          syncCallsBeforeOldRejection
        );
        expect(newHook.result.current.permission).toBe('granted');
        expect(newHook.result.current.backgroundEnabled).toBe(true);
        expect(newHook.result.current.initializationError).toBe('');
      } finally {
        oldPermissionRequest.resolve(false);
        await settleStartedRuntimeTasks();
      }
    }
  );

  it.each(['during-channel-creation', 'after-os-request', 'before-background-registration'] as const)(
    'handles runtime replacement at %s with explicit outcomes, single-flight OS permission, and active-only background registration',
    async (replacementPoint) => {
      const initial = defaultNotificationState();
      initial.sources.nodeseek.identityKey = 'nodeseek:42';
      let persisted = JSON.stringify(initial);
      const pendingMarkWrite = Promise.withResolvers<void>();
      let blockMarkWrite = false;
      let markWriteEntered = false;
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        const parsed = JSON.parse(value);
        if (blockMarkWrite && parsed.androidPermissionRequestStarted === true) {
          markWriteEntered = true;
          await pendingMarkWrite.promise;
        }
        persisted = value;
      });
      jest.mocked(notificationPermissionGranted).mockResolvedValue(false);

      const channelPending = Promise.withResolvers<void>();
      const osPermissionPending = Promise.withResolvers<boolean>();
      if (replacementPoint === 'during-channel-creation') {
        jest.mocked(ensureMessageNotificationChannel).mockReturnValueOnce(channelPending.promise);
        jest.mocked(requestNotificationPermission).mockResolvedValueOnce(true);
      } else if (replacementPoint === 'after-os-request') {
        jest.mocked(requestNotificationPermission).mockReturnValueOnce(osPermissionPending.promise);
      } else {
        blockMarkWrite = true;
        jest.mocked(requestNotificationPermission).mockResolvedValueOnce(true);
      }

      const sessions = nodeSeekSessions('confirmed');
      const oldHook = await renderHook(
        () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
        { wrapper: QueryTestWrapper }
      );
      let newHook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useNotificationsRuntime>, unknown>>> | null =
        null;
      try {
        await waitFor(() => expect(oldHook.result.current.ready).toBe(true));
        await waitFor(() => expect(oldHook.result.current.permission).toBe('denied'));
        jest.mocked(syncNotificationBackgroundRegistration).mockClear();

        let oldOperation: Promise<unknown> | undefined;
        await act(async () => {
          oldOperation = oldHook.result.current.setGlobalEnabled(true);
        });

        if (replacementPoint === 'during-channel-creation') {
          await waitFor(() => expect(ensureMessageNotificationChannel).toHaveBeenCalledTimes(1));
          expect(requestNotificationPermission).not.toHaveBeenCalled();
          expect(JSON.parse(persisted)).toMatchObject({
            globalEnabled: true,
            hasOptedIn: true,
            androidPermissionRequestStarted: false
          });

          // Replace runtime BEFORE OS permission call is issued.
          newHook = await renderHook(
            () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
            { wrapper: QueryTestWrapper }
          );
          await waitFor(() => expect(newHook!.result.current.ready).toBe(true));
          expect(newHook.result.current.state).toMatchObject({
            globalEnabled: true,
            hasOptedIn: true,
            androidPermissionRequestStarted: false
          });

          const syncCallsBeforeOldChannel = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;
          await act(async () => {
            channelPending.resolve();
            const oldOutcome = await oldOperation;
            expect(oldOutcome).toEqual({ status: 'invalidated' });
          });
          expect(requestNotificationPermission).not.toHaveBeenCalled();
          expect(JSON.parse(persisted).androidPermissionRequestStarted).toBe(false);
          expect(jest.mocked(syncNotificationBackgroundRegistration).mock.calls).toHaveLength(
            syncCallsBeforeOldChannel
          );

          // User-initiated action on the new runtime triggers exactly 1 OS permission request.
          let newOutcome: unknown;
          await act(async () => {
            newOutcome = await (
              newHook!.result.current as unknown as { requestPermission: () => Promise<unknown> }
            ).requestPermission();
          });
          expect(newOutcome).toEqual({ status: 'completed', granted: true });
          expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
          expect(JSON.parse(persisted)).toMatchObject({
            globalEnabled: true,
            hasOptedIn: true,
            androidPermissionRequestStarted: true
          });
          expect(newHook.result.current.backgroundEnabled).toBe(true);
          expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(
            expect.objectContaining({
              globalEnabled: true,
              hasOptedIn: true,
              androidPermissionRequestStarted: true
            }),
            true,
            ['nodeseek']
          );
          return;
        }

        if (replacementPoint === 'after-os-request') {
          await waitFor(() => expect(requestNotificationPermission).toHaveBeenCalledTimes(1));
          await waitFor(() => expect(JSON.parse(persisted).androidPermissionRequestStarted).toBe(true));

          // Replace runtime AFTER OS permission request is issued while OS prompt is still pending.
          newHook = await renderHook(
            () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
            { wrapper: QueryTestWrapper }
          );
          await waitFor(() => expect(newHook!.result.current.ready).toBe(true));
          expect(newHook.result.current.state).toMatchObject({
            globalEnabled: true,
            hasOptedIn: true,
            androidPermissionRequestStarted: true
          });

          // Even if the new runtime triggers a permission request while the first OS call is still pending,
          // process-wide single-flight keeps total OS permission requests at 1.
          const syncCallsBeforeSettlement = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;
          await act(async () => {
            osPermissionPending.resolve(false);
            const oldOutcome = await oldOperation;
            expect(oldOutcome).toEqual({ status: 'invalidated' });
          });
          expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
          expect(jest.mocked(syncNotificationBackgroundRegistration).mock.calls).toHaveLength(
            syncCallsBeforeSettlement
          );
          return;
        }

        // Replacement point (c): OS permission resolved, replaced BEFORE background registration runs.
        await waitFor(() => expect(requestNotificationPermission).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(markWriteEntered).toBe(true));
        expect(syncNotificationBackgroundRegistration).not.toHaveBeenCalledWith(
          expect.anything(),
          true,
          expect.anything()
        );

        jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
        newHook = await renderHook(
          () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
          { wrapper: QueryTestWrapper }
        );
        await waitFor(() => expect(newHook!.result.current.ready).toBe(true));
        await waitFor(() => expect(newHook!.result.current.backgroundEnabled).toBe(true));
        const syncCallsBeforeOldSettles = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;

        await act(async () => {
          pendingMarkWrite.resolve();
          const oldOutcome = await oldOperation;
          expect(oldOutcome).toEqual({ status: 'invalidated' });
        });
        expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
        expect(jest.mocked(syncNotificationBackgroundRegistration).mock.calls).toHaveLength(syncCallsBeforeOldSettles);
        expect(JSON.parse(persisted)).toMatchObject({
          globalEnabled: true,
          hasOptedIn: true,
          androidPermissionRequestStarted: true
        });
      } finally {
        channelPending.resolve();
        osPermissionPending.resolve(false);
        pendingMarkWrite.resolve();
        await settleStartedRuntimeTasks();
      }
    }
  );

  it('reuses the process-wide in-flight OS permission call when a replacement runtime requests permission before settlement', async () => {
    const initial = defaultNotificationState();
    initial.sources.nodeseek.identityKey = 'nodeseek:42';
    let persisted = JSON.stringify(initial);
    const pendingMarkWrite = Promise.withResolvers<void>();
    let markWriteStarted = false;
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      if (JSON.parse(value).androidPermissionRequestStarted === true && !markWriteStarted) {
        markWriteStarted = true;
        await pendingMarkWrite.promise;
      }
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
    const sharedOsRequest = Promise.withResolvers<boolean>();
    jest.mocked(requestNotificationPermission).mockReturnValueOnce(sharedOsRequest.promise);

    const sessions = nodeSeekSessions('confirmed');
    const oldHook = await renderHook(
      () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
      { wrapper: QueryTestWrapper }
    );
    let newHook: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useNotificationsRuntime>, unknown>>> | null =
      null;
    try {
      await waitFor(() => expect(oldHook.result.current.ready).toBe(true));
      let oldOp: Promise<NotificationOperationOutcome> | undefined;
      await act(async () => {
        oldOp = oldHook.result.current.setGlobalEnabled(true);
      });
      await waitFor(() => expect(requestNotificationPermission).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(markWriteStarted).toBe(true));

      // Replacement runtime mounts while old OS call is still pending and markWrite has not persisted yet.
      newHook = await renderHook(
        () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(newHook!.result.current.ready).toBe(true));
      expect(newHook.result.current.state.androidPermissionRequestStarted).toBe(false);

      // User initiates permission request on the new runtime: joins process-wide single-flight (total OS calls stays 1!).
      let newOp: Promise<NotificationOperationOutcome> | undefined;
      await act(async () => {
        newOp = newHook!.result.current.requestPermission();
      });
      expect(requestNotificationPermission).toHaveBeenCalledTimes(1);

      await act(async () => {
        pendingMarkWrite.resolve();
        sharedOsRequest.resolve(true);
        const [oldOutcome, newOutcome] = await Promise.all([oldOp, newOp]);
        expect(oldOutcome).toEqual({ status: 'invalidated' });
        expect(newOutcome).toEqual({ status: 'completed', granted: true });
      });

      expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
      expect(ensureMessageNotificationChannel).toHaveBeenCalledTimes(1);
      expect(newHook.result.current.permission).toBe('granted');
      expect(newHook.result.current.backgroundEnabled).toBe(true);
      expect(JSON.parse(persisted)).toMatchObject({
        globalEnabled: true,
        hasOptedIn: true,
        androidPermissionRequestStarted: true
      });
    } finally {
      pendingMarkWrite.resolve();
      sharedOsRequest.resolve(false);
      await settleStartedRuntimeTasks();
    }
  });

  it.each(['system-settled-first', 'granted-after-replacement', 'marker-write-failed'] as const)(
    'does not repeat an Android permission request and lets the current runtime settle it after %s',
    async (scenario) => {
      const initial = defaultNotificationState();
      initial.sources.nodeseek.identityKey = 'nodeseek:42';
      let persisted = JSON.stringify(initial);
      const markerRelease = Promise.withResolvers<void>();
      const osRequest = Promise.withResolvers<boolean>();
      let markerWrites = 0;
      let granted = false;
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        if (JSON.parse(value).androidPermissionRequestStarted && ++markerWrites === 1) {
          if (scenario === 'marker-write-failed') throw new Error('storage unavailable');
          if (scenario === 'system-settled-first') await markerRelease.promise;
        }
        persisted = value;
      });
      jest.mocked(notificationPermissionGranted).mockImplementation(async () => granted);
      jest.mocked(requestNotificationPermission).mockReturnValueOnce(osRequest.promise);
      const options = { ...runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek']), appActive: true };
      const renderRuntime = () => renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
      const first = await renderRuntime();
      try {
        await waitFor(() => expect(first.result.current.ready).toBe(true));
        let firstRequest: Promise<NotificationOperationOutcome> | undefined;
        await act(async () => {
          firstRequest = first.result.current.setGlobalEnabled(true);
        });
        await waitFor(() => expect(markerWrites).toBe(1));
        expect(requestNotificationPermission).toHaveBeenCalledTimes(1);

        if (scenario !== 'granted-after-replacement') {
          await act(async () => osRequest.resolve(false));
          if (scenario === 'marker-write-failed') await act(async () => void (await firstRequest));
        } else {
          expect(JSON.parse(persisted).androidPermissionRequestStarted).toBe(true);
        }
        const replacement = await renderRuntime();
        await waitFor(() => expect(replacement.result.current.ready).toBe(true));
        expect(replacement.result.current.permission).toBe('denied');

        if (scenario === 'granted-after-replacement') {
          granted = true;
          await act(async () => osRequest.resolve(true));
          await waitFor(() => expect(replacement.result.current.permission).toBe('granted'));
          await waitFor(() => expect(replacement.result.current.backgroundEnabled).toBe(true));
        } else {
          let replacementRequest: Promise<NotificationOperationOutcome> | undefined;
          await act(async () => {
            replacementRequest = replacement.result.current.requestPermission();
          });
          markerRelease.resolve();
          await act(async () => {
            await Promise.all([firstRequest, replacementRequest]);
          });
        }

        expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
        expect(JSON.parse(persisted).androidPermissionRequestStarted).toBe(true);
      } finally {
        markerRelease.resolve();
        osRequest.resolve(false);
        await settleStartedRuntimeTasks();
      }
    }
  );

  it('keeps androidPermissionRequestStarted false when channel preparation fails before OS permission is issued and allows retry', async () => {
    const initial = defaultNotificationState();
    initial.sources.nodeseek.identityKey = 'nodeseek:42';
    let persisted = JSON.stringify(initial);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
    jest
      .mocked(ensureMessageNotificationChannel)
      .mockRejectedValueOnce(new Error('channel creation failed'))
      .mockResolvedValueOnce(undefined);
    jest.mocked(requestNotificationPermission).mockResolvedValueOnce(true);

    const sessions = nodeSeekSessions('confirmed');
    const hook = await renderHook(
      () => useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo'])),
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(hook.result.current.ready).toBe(true));
      let firstOutcome: NotificationOperationOutcome | undefined;
      await act(async () => {
        firstOutcome = await hook.result.current.setGlobalEnabled(true);
      });
      expect(firstOutcome).toEqual({ status: 'permission-read-failed' });
      expect(requestNotificationPermission).not.toHaveBeenCalled();
      expect(JSON.parse(persisted)).toMatchObject({
        globalEnabled: true,
        hasOptedIn: true,
        androidPermissionRequestStarted: false
      });
      expect(hook.result.current.permission).toBe('unavailable');
      expect(hook.result.current.backgroundEnabled).toBe(false);

      let retryOutcome: NotificationOperationOutcome | undefined;
      await act(async () => {
        retryOutcome = await hook.result.current.requestPermission();
      });
      expect(retryOutcome).toEqual({ status: 'completed', granted: true });
      expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
      expect(JSON.parse(persisted)).toMatchObject({
        globalEnabled: true,
        hasOptedIn: true,
        androidPermissionRequestStarted: true
      });
      expect(hook.result.current.permission).toBe('granted');
      expect(hook.result.current.backgroundEnabled).toBe(true);
    } finally {
      await settleStartedRuntimeTasks();
    }
  });

  it.each(['global', 'source'] as const)(
    'retries a failed Android digest dismissal on resume after disabling %s notifications',
    async (scope) => {
      const stored = defaultNotificationState();
      stored.globalEnabled = true;
      stored.hasOptedIn = true;
      stored.sources.nodeseek = {
        ...stored.sources.nodeseek,
        intentEnabled: true,
        identityKey: 'nodeseek:42',
        notificationIdentifier: 'old-android-id'
      };
      let persisted = JSON.stringify(stored);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
      jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
      let options = {
        ...runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek', 'linuxdo', 'yaohuo']),
        appActive: true,
        remoteReady: false
      };
      const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
      await waitFor(() => expect(hook.result.current.backgroundEnabled).toBe(true));
      const failure = new Error('dismiss failed');
      jest.mocked(dismissSourceNotification).mockImplementationOnce(async () => {
        expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(
          expect.objectContaining({ globalEnabled: scope === 'source' }),
          true,
          scope === 'source' ? [] : ['nodeseek']
        );
        throw failure;
      });

      await act(async () => {
        const disable =
          scope === 'global'
            ? hook.result.current.setGlobalEnabled(false)
            : hook.result.current.setSourceEnabled('nodeseek', false);
        await expect(disable).rejects.toBe(failure);
      });
      expect(dismissSourceNotification).toHaveBeenCalledWith('nodeseek', 'old-android-id', 'nodeseek:42');
      expect(hook.result.current.backgroundEnabled).toBe(false);
      expect((await loadNotificationState()).sources.nodeseek.notificationIdentifier).toBe('old-android-id');

      options = { ...options, appActive: false };
      await hook.rerender(undefined);
      options = { ...options, appActive: true };
      await hook.rerender(undefined);
      await waitFor(async () =>
        expect((await loadNotificationState()).sources.nodeseek.notificationIdentifier).toBeUndefined()
      );
      expect(dismissSourceNotificationExact).toHaveBeenCalledTimes(1);
      expect(dismissSourceNotificationExact).toHaveBeenCalledWith('old-android-id');

      options = { ...options, appActive: false };
      await hook.rerender(undefined);
      options = { ...options, appActive: true };
      await hook.rerender(undefined);
      await settleStartedRuntimeTasks(false);
      expect(dismissSourceNotificationExact).toHaveBeenCalledTimes(1);
      await settleStartedRuntimeTasks();
    }
  );

  it('settles both in-memory identifiers when disabled source dismissals finish together', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek.notificationIdentifier = 'old-n';
    stored.sources.linuxdo.notificationIdentifier = 'old-l';
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const release = Promise.withResolvers<void>();
    jest.mocked(dismissSourceNotificationExact).mockImplementation(() => release.promise);
    const options = {
      ...runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek', 'linuxdo']),
      remoteReady: false
    };
    const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(dismissSourceNotificationExact).toHaveBeenCalledTimes(2));
    await act(async () => release.resolve());
    await waitFor(async () => {
      const state = await loadNotificationState();
      expect(state.sources.nodeseek.notificationIdentifier).toBeUndefined();
      expect(state.sources.linuxdo.notificationIdentifier).toBeUndefined();
    });
    expect(hook.result.current.state.sources.nodeseek.notificationIdentifier).toBeUndefined();
    expect(hook.result.current.state.sources.linuxdo.notificationIdentifier).toBeUndefined();
  });

  it('settles a cold disabled digest without clearing a replacement after the user re-enables delivery', async () => {
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      intentEnabled: false,
      identityKey: 'nodeseek:42',
      baselineReady: false,
      deliveredIds: [],
      notificationIdentifier: 'old-android-id'
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const dismissal = Promise.withResolvers<void>();
    jest.mocked(dismissSourceNotificationExact).mockReturnValueOnce(dismissal.promise);
    const options = {
      ...runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek', 'linuxdo', 'yaohuo']),
      remoteReady: false
    };
    const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(dismissSourceNotificationExact).toHaveBeenCalledWith('old-android-id'));
      await act(async () => {
        await hook.result.current.setSourceEnabled('nodeseek', true);
        const scope = readNotificationDeliveryScope(await loadNotificationState(), 'nodeseek')!;
        await recordNotificationDelivery('nodeseek', scope, ['baseline'], {
          lastSuccessAt: '2026-11-20T00:00:00Z'
        });
        const replacement = await recordNotificationDelivery(
          'nodeseek',
          scope,
          ['new'],
          { lastSuccessAt: '2026-11-20T00:01:00Z' },
          { expectedNewIds: ['new'], previousIdentifier: 'old-android-id', notificationIdentifier: 'new-android-id' }
        );
        expect(replacement.committed).toBe(true);
        dismissal.resolve();
      });
      await waitFor(() =>
        expect(hook.result.current.state.sources.nodeseek.notificationIdentifier).toBe('new-android-id')
      );
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        notificationIdentifier: 'new-android-id',
        deliveredIds: ['new', 'baseline'],
        intentEnabled: true
      });
      expect(dismissSourceNotificationExact).toHaveBeenCalledTimes(1);
    } finally {
      dismissal.resolve();
      await settleStartedRuntimeTasks();
    }
  });

  it('retains the trusted identity, cache, and delivery watermark while identity is unknown', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:known']
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const notificationCache = { items: ['cached'] };
    appQueryClient.setQueryData(forumQueryKeys.notifications('nodeseek'), notificationCache);
    const fetcher = jest.fn();

    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('unknown'),
            ['nodeseek']
          ),
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(hook.result.current.identityKeys.nodeseek).toBe('nodeseek:42'));
    expect(hook.result.current.activeSources).not.toContain('nodeseek');
    expect(hook.result.current.state.sources.nodeseek.deliveredIds).toEqual(['reply:known']);
    expect(appQueryClient.getQueryData(forumQueryKeys.notifications('nodeseek'))).toBe(notificationCache);
    expect(dismissSourceNotification).not.toHaveBeenCalledWith('nodeseek', expect.anything(), expect.anything());
    expect(fetcher).not.toHaveBeenCalled();
    await settleStartedRuntimeTasks();
  });

  function renderYaohuoDeliveryRuntime(fetcher: Fetcher) {
    const actual = jest.requireActual<typeof import('@/platform/notifications/notificationWorker')>(
      '@/platform/notifications/notificationWorker'
    );
    jest.mocked(runNotificationBackgroundWorker).mockImplementation(actual.runNotificationBackgroundWorker);
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.sources.yaohuo = {
      ...stored.sources.yaohuo,
      intentEnabled: true,
      identityKey: 'yaohuo:7',
      baselineReady: true
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        yaohuo: {
          site: 'yaohuo',
          status: 'logged-in',
          cookieSummary: [],
          isVerifying: false,
          currentUser: {
            source: 'yaohuo',
            id: '7',
            username: 'alice',
            url: 'https://yaohuo.me/bbs/userinfo.aspx?touserid=7'
          }
        }
      })
    );
    const options = { ...runtimeOptions(undefined, sessions, ['yaohuo']), appActive: true, fetcher };
    return renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
  }

  function inboxPage(page: number, total: number, unread: boolean) {
    return new Response(
      `<ul class="msglist-rows"><li><a class="msglist-row${unread ? ' is-unread' : ''}" href="/bbs/messagelist_view.aspx?id=${page}"><span class="msglist-from">甲</span></a></li></ul>
       <div class="showpage">${page}/${total} 页</div>`,
      { status: 200, headers: { 'content-type': 'text/html' } }
    );
  }

  it('reads each Yaohuo inbox page once per foreground round and delivers only within the first 60 raw rows', async () => {
    useSnapshotClock();
    let unreadPage = 65;
    let brokenTail = false;
    const requestedPages: number[] = [];
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      expect(url.pathname).toBe('/bbs/messagelist.aspx');
      const page = Number(url.searchParams.get('page'));
      requestedPages.push(page);
      if (brokenTail && page === 65) return new Response('<p>无法识别的收件箱</p>');
      return inboxPage(page, 65, page === unreadPage);
    };
    const hook = await renderYaohuoDeliveryRuntime(fetcher);
    await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(1));
    expect(hook.result.current.unreadTotal).toBe(1);
    expect((await loadNotificationState()).sources.yaohuo).toMatchObject({ unreadCount: 1, deliveredIds: [] });
    expect(presentSourceNotification).not.toHaveBeenCalled();
    const onePass = Array.from({ length: 65 }, (_, i) => i + 1);
    expect(requestedPages).toEqual(onePass);

    unreadPage = 60;
    await act(async () => {
      await hook.result.current.refreshSnapshots();
    });
    await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(2));
    expect(requestedPages).toEqual([...onePass, ...onePass]);
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
    expect((await loadNotificationState()).sources.yaohuo).toMatchObject({ unreadCount: 1, deliveredIds: ['60'] });

    unreadPage = 1;
    brokenTail = true;
    await act(async () => {
      await hook.result.current.refreshSnapshots();
    });
    expect(requestedPages).toEqual([...onePass, ...onePass, ...onePass]);
    expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2);
    expect(recordNotificationDelivery).toHaveBeenCalledTimes(2);
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
  });

  it('drops a Yaohuo delivery waiting on Android after a new snapshot sees the message was read', async () => {
    useSnapshotClock();
    let unread = true;
    const release = Promise.withResolvers<void>();
    jest.mocked(reconcileSourceNotificationSlots).mockImplementationOnce(() => release.promise);
    const fetcher = jest.fn(async () => inboxPage(1, 1, unread));
    const hook = await renderYaohuoDeliveryRuntime(fetcher);
    try {
      await waitFor(() => expect(reconcileSourceNotificationSlots).toHaveBeenCalledTimes(1));
      unread = false;
      await act(async () => {
        await hook.result.current.refreshSnapshots();
      });
      await waitFor(() => expect(hook.result.current.unreadTotal).toBe(0));
      await act(async () => release.resolve());
      await settleStartedRuntimeTasks(false);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(presentSourceNotification).not.toHaveBeenCalled();
      expect((await loadNotificationState()).sources.yaohuo).toMatchObject({ unreadCount: 0, deliveredIds: [] });
    } finally {
      release.resolve();
    }
  });

  it('refreshes and persists current unread before running shared delivery', async () => {
    useSnapshotClock();
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      ...stored.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:old']
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const fetcher = jest.fn(
      async () =>
        new Response(JSON.stringify({ atMe: 0, reply: 1, message: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );

    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed'),
            ['nodeseek']
          ),
          appActive: true,
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalled());
    await waitFor(() => expect(hook.result.current.unreadTotal).toBe(1));
    await waitFor(() => expect(JSON.parse(persisted).sources.nodeseek.unreadCount).toBe(1));
    expect(runNotificationBackgroundWorker).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }));
    const dependencies = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
    jest.mocked(dismissSourceNotification).mockClear();
    await dependencies.system.presentDigest(
      'nodeseek',
      {
        title: 'NodeSeek',
        body: 'Alice 发表了回复',
        data: { source: 'nodeseek' }
      },
      'wz-message-nodeseek-nodeseek%3A42',
      async () => undefined
    );
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
    await dependencies.system.dismissDigest('wz-message-nodeseek-nodeseek%3A42');
    expect(dismissSourceNotificationExact).toHaveBeenCalledWith('wz-message-nodeseek-nodeseek%3A42');
    expect(dismissSourceNotification).not.toHaveBeenCalled();
    await dependencies.system.reconcileDigests('nodeseek', 'nodeseek:42', 'wz-message-nodeseek-nodeseek%3A42');
    expect(reconcileSourceNotificationSlots).toHaveBeenCalledWith(
      'nodeseek',
      'nodeseek:42',
      'wz-message-nodeseek-nodeseek%3A42'
    );
    await settleStartedRuntimeTasks();
  });

  it('gives the foreground worker a canonical private-access predicate', async () => {
    useSnapshotClock();
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      ...stored.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:old']
    };
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    let snapshot: SessionRuntimeSnapshot = {
      source: 'nodeseek',
      authenticated: true,
      authSurfaceOpen: false,
      identityKey: 'nodeseek:42',
      identityTrust: 'confirmed',
      sessionEpoch: 1,
      sourceEnabled: true
    };
    const privateAccessAllowed = jest.fn((_source: NotificationSource, identityKey: string) => {
      return (
        snapshot.sourceEnabled !== false &&
        snapshot.authenticated &&
        !snapshot.authSurfaceOpen &&
        snapshot.identityTrust === 'confirmed' &&
        snapshot.identityKey === identityKey
      );
    });
    const fetcher = jest.fn(
      async () =>
        new Response(JSON.stringify({ atMe: 0, reply: 1, message: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );

    await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed'),
            ['nodeseek']
          ),
          appActive: true,
          fetcher,
          privateAccessAllowed
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalled());
    const dependencies = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
    expect(dependencies.privateAccessAllowed).toBeDefined();
    await expect(dependencies.privateAccessAllowed?.('nodeseek', 'nodeseek:42')).resolves.toBe(true);

    snapshot = { ...snapshot, identityTrust: 'unknown' };
    await expect(dependencies.privateAccessAllowed?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
    snapshot = { ...snapshot, identityTrust: 'confirmed', authSurfaceOpen: true };
    await expect(dependencies.privateAccessAllowed?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
    snapshot = { ...snapshot, authSurfaceOpen: false, identityKey: 'nodeseek:84' };
    await expect(dependencies.privateAccessAllowed?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
    snapshot = { ...snapshot, identityKey: 'nodeseek:42', authenticated: false };
    await expect(dependencies.privateAccessAllowed?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
    snapshot = { ...snapshot, authenticated: true, sourceEnabled: false };
    await expect(dependencies.privateAccessAllowed?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
    await settleStartedRuntimeTasks();
  });

  it.each(['rerun', 'cleanup', 'epoch', 'identity', 'disable', 'unmount', 'permission'] as const)(
    'coalesces repeated foreground deliveries and respects %s before the next run',
    async (change) => {
      useSnapshotClock();
      jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
      const stored = defaultNotificationState();
      stored.globalEnabled = true;
      stored.sources.nodeseek = { ...stored.sources.nodeseek, identityKey: 'nodeseek:42', intentEnabled: true };
      let persisted = JSON.stringify(stored);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof runNotificationBackgroundWorker>>>();
      const pendingRerun = Promise.withResolvers<Awaited<ReturnType<typeof runNotificationBackgroundWorker>>>();
      const pendingCleanup = Promise.withResolvers<void>();
      const nextSessionSnapshot = Promise.withResolvers<Response>();
      let waitingForNextSession = false;
      const unread = () => Response.json({ atMe: 0, reply: 1, message: 0 });
      jest.mocked(runNotificationBackgroundWorker).mockImplementationOnce((dependencies) => {
        if (change === 'cleanup') {
          dependencies.captureDeliverySettlement?.(pendingCleanup.promise);
          return Promise.resolve({ status: 'failed', reason: 'deadline', delivered: 0, failedSources: 0 });
        }
        return pending.promise;
      });
      if (change === 'rerun') {
        jest.mocked(runNotificationBackgroundWorker).mockImplementationOnce(() => pendingRerun.promise);
      }
      let options = {
        ...runtimeOptions(
          jest.fn(() => true),
          nodeSeekSessions('confirmed'),
          ['nodeseek']
        ),
        appActive: true,
        fetcher: jest.fn(async () => (waitingForNextSession ? nextSessionSnapshot.promise : unread()))
      };
      const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
      try {
        await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1));
        for (let index = 0; index < 8; index += 1) {
          await act(async () => {
            await hook.result.current.refreshSnapshots();
          });
          await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(index + 2));
        }
        expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1);
        if (change === 'epoch') {
          waitingForNextSession = true;
          options = { ...options, sessionEpochs: { ...options.sessionEpochs, nodeseek: 1 } };
          await act(async () => hook.rerender(undefined));
        } else if (change === 'identity') {
          options = { ...options, sessions: nodeSeekSessions('confirmed', '84'), appActive: false };
          await act(async () => hook.rerender(undefined));
        } else if (change === 'disable') {
          await act(async () => {
            await hook.result.current.setSourceEnabled('nodeseek', false);
          });
        } else if (change === 'unmount') {
          await act(async () => hook.unmount());
        } else if (change === 'permission') {
          jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
          options = { ...options, appActive: false };
          await act(async () => hook.rerender(undefined));
          options = { ...options, appActive: true };
          await act(async () => hook.rerender(undefined));
          await waitFor(() => expect(hook.result.current.permission).toBe('denied'));
        }
        if (change !== 'rerun' && change !== 'cleanup') {
          const running = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
          await expect(running.privateAccessAllowed?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
        }
        await act(async () => {
          pending.resolve({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
          if (change === 'cleanup') pendingCleanup.resolve();
        });
        if (change === 'rerun' || change === 'cleanup') {
          await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(2));
        } else {
          await settleStartedRuntimeTasks(false);
          expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1);
        }
        if (change === 'epoch') {
          await act(async () => nextSessionSnapshot.resolve(unread()));
          await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(2));
          const current = jest.mocked(runNotificationBackgroundWorker).mock.calls[1]![0];
          await expect(current.privateAccessAllowed?.('nodeseek', 'nodeseek:42')).resolves.toBe(true);
        }
        if (change === 'rerun') {
          for (let index = 0; index < 8; index += 1) {
            await act(async () => {
              await hook.result.current.refreshSnapshots();
            });
            await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(index + 10));
          }
          expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(2);
          await act(async () => {
            pendingRerun.resolve({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
          });
          await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(3));
        }
      } finally {
        pending.resolve({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
        pendingRerun.resolve({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
        pendingCleanup.resolve();
        nextSessionSnapshot.resolve(unread());
        await settleStartedRuntimeTasks();
      }
    }
  );

  it('delivers changed message IDs from both sources after one coalesced rerun with unchanged unread totals', async () => {
    useSnapshotClock();
    const actual = jest.requireActual<typeof import('@/platform/notifications/notificationWorker')>(
      '@/platform/notifications/notificationWorker'
    );
    const sources = ['nodeseek', 'linuxdo'] as const;
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    for (const source of sources) {
      stored.sources[source] = {
        ...stored.sources[source],
        identityKey: `${source}:${source === 'nodeseek' ? '42' : '84'}`,
        intentEnabled: true,
        baselineReady: true,
        deliveredIds: ['known']
      };
    }
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const acknowledgment = Promise.withResolvers<void>();
    let messageId = 'first';
    jest.mocked(presentSourceNotification).mockImplementation(async (_source, _digest, identifier) => {
      await acknowledgment.promise;
      return identifier;
    });
    const listPage = jest.fn(async (source: NotificationSource) => ({
      quality: 'complete' as const,
      items: [
        {
          source,
          id: messageId,
          kind: 'reply' as const,
          actor: { name: `${source}-${messageId}` },
          title: 'A reply',
          createdAt: null,
          unread: true,
          target: { type: 'information' as const }
        }
      ],
      cursor: null,
      hasMore: false
    }));
    jest.mocked(runNotificationBackgroundWorker).mockImplementation((dependencies) =>
      actual.runNotificationBackgroundWorker({
        ...dependencies,
        network: { ...dependencies.network, listPage }
      })
    );
    const fetcher = jest.fn(
      async (input: string | URL | Request) =>
        new Response(
          JSON.stringify(
            String(input).includes('nodeseek')
              ? { atMe: 0, reply: 1, message: 0 }
              : { current_user: { username: 'bob', grouped_unread_notifications: { 2: 1 } } }
          ),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekAndLinuxDoSessions(),
            sources
          ),
          appActive: true,
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(presentSourceNotification).toHaveBeenCalled());
      await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));
      for (let index = 0; index < 8; index += 1) {
        await act(async () => {
          await hook.result.current.refreshSnapshots();
        });
        await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes((index + 2) * 2));
      }
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1);
      expect(hook.result.current.unreadTotal).toBe(2);
      messageId = 'replacement';
      await act(async () => acknowledgment.resolve());
      await settleStartedRuntimeTasks(false);
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(2);
      const rerun = jest.mocked(runNotificationBackgroundWorker).mock.calls[1]![0];
      expect(new Set(rerun.sources)).toEqual(new Set(sources));
      const state = await loadNotificationState();
      for (const source of sources) {
        expect(state.sources[source].deliveredIds).toContain('replacement');
        expect(state.sources[source].unreadCount).toBe(1);
        expect(presentSourceNotification).toHaveBeenCalledWith(
          source,
          expect.objectContaining({ body: `${source}-replacement发表了回复` }),
          state.sources[source].notificationIdentifier,
          expect.any(Function)
        );
      }
      expect(listPage.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      acknowledgment.resolve();
      await settleStartedRuntimeTasks();
    }
  });

  it('holds Android registration and delivery until a provisional read handoff commits', async () => {
    const actual = jest.requireActual<typeof import('@/platform/notifications/notificationWorker')>(
      '@/platform/notifications/notificationWorker'
    );
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['known']
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const listPage = jest.fn(async () => ({
      quality: 'complete' as const,
      items: [
        {
          source: 'nodeseek' as const,
          id: 'new-reply',
          kind: 'reply' as const,
          actor: { name: 'Fixture' },
          title: 'A reply',
          createdAt: null,
          unread: true,
          target: { type: 'information' as const }
        }
      ],
      cursor: null,
      hasMore: false
    }));
    jest
      .mocked(runNotificationBackgroundWorker)
      .mockImplementation((dependencies) =>
        actual.runNotificationBackgroundWorker({ ...dependencies, network: { ...dependencies.network, listPage } })
      );
    const options = runtimeOptions(undefined, nodeSeekSessions('confirmed'), ['nodeseek']);
    const fetcher = jest.fn(async () => Response.json({ atMe: 0, reply: 1, message: 0 }));
    let handoffPending = true;
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...options,
          appActive: true,
          fetcher,
          privateAccessAllowed: (source, identity, access) =>
            (access !== 'settled-session' || !handoffPending) && options.privateAccessAllowed(source, identity)
        }),
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(hook.result.current.unreadTotal).toBe(1));
      await settleStartedRuntimeTasks(false);
      expect(hook.result.current.activeSources).toEqual(['nodeseek']);
      expect(hook.result.current.backgroundEnabled).toBe(false);
      expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(expect.anything(), true, []);
      expect(listPage).not.toHaveBeenCalled();
      expect(presentSourceNotification).not.toHaveBeenCalled();
      expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual(['known']);

      handoffPending = false;
      await act(async () => hook.rerender({}));
      await waitFor(() => expect(hook.result.current.backgroundEnabled).toBe(true));
      expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(expect.anything(), true, ['nodeseek']);
      await waitFor(() => expect(presentSourceNotification).toHaveBeenCalledTimes(1));
      expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toContain('new-reply');
    } finally {
      await settleStartedRuntimeTasks();
    }
  });

  it('does not suppress foreground delivery when snapshot persistence fails', async () => {
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      ...stored.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:old']
    };
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage unavailable'));
    const fetcher = jest.fn(
      async () =>
        new Response(JSON.stringify({ atMe: 0, reply: 1, message: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );

    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(
            jest.fn(() => true),
            nodeSeekSessions('confirmed'),
            ['nodeseek']
          ),
          appActive: true,
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() =>
      expect(runNotificationBackgroundWorker).toHaveBeenCalledWith(
        expect.objectContaining({
          sources: ['nodeseek']
        })
      )
    );
    await waitFor(() => expect(hook.result.current.unreadTotal).toBe(1));
    await settleStartedRuntimeTasks();
  });

  it('still presents an Android notification while the message center is visible', async () => {
    useSnapshotClock();
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      ...stored.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:old']
    };
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    const fetcher = jest.fn(
      async () =>
        new Response(JSON.stringify({ atMe: 0, reply: 1, message: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    const appActive = true;
    const options = runtimeOptions(
      jest.fn(() => true),
      nodeSeekSessions('confirmed'),
      ['nodeseek']
    );
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...options,
          appActive,
          fetcher
        }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalled());
    const dependencies = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
    await act(async () => {
      hook.result.current.setCenterVisible(true);
    });

    await expect(
      dependencies.system.presentDigest(
        'nodeseek',
        {
          title: 'NodeSeek',
          body: 'Alice 发表了回复',
          data: { source: 'nodeseek' }
        },
        'wz-message-nodeseek-nodeseek%3A42',
        async () => undefined
      )
    ).resolves.toBe('wz-message-nodeseek-nodeseek%3A42');
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
    await settleStartedRuntimeTasks();
  });

  it('clears the previous account watermark after a confirmed account switch', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek = {
      ...stored.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:known'],
      unreadCount: 7
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    appQueryClient.setQueryData(forumQueryKeys.notifications('nodeseek'), { items: ['cached'] });

    let sessions = nodeSeekSessions('confirmed');
    const seenUnreadTotals: number[] = [];
    const hook = await renderHook(
      () => {
        const runtime = useNotificationsRuntime(
          runtimeOptions(
            jest.fn(() => true),
            sessions,
            ['nodeseek']
          )
        );
        seenUnreadTotals.push(runtime.unreadTotal);
        return runtime;
      },
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    seenUnreadTotals.length = 0;
    sessions = nodeSeekSessions('confirmed', '84');
    await act(async () => hook.rerender({}));

    await waitFor(() => expect(hook.result.current.state.sources.nodeseek.identityKey).toBe('nodeseek:84'));
    expect(hook.result.current.identityKeys.nodeseek).toBe('nodeseek:84');
    expect(seenUnreadTotals).not.toContain(7);
    expect(hook.result.current.state.sources.nodeseek.deliveredIds).toEqual([]);
    expect(appQueryClient.getQueryData(forumQueryKeys.notifications('nodeseek'))).toBeUndefined();
    await settleStartedRuntimeTasks();
  });

  it('retains the old dismissal owner on account change and retries it on resume', async () => {
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:known'],
      notificationIdentifier: 'old-android-id'
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    let sessions = nodeSeekSessions('confirmed', '42');
    let appActive = false;
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(undefined, sessions, ['nodeseek']),
          appActive,
          remoteReady: false
        }),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.backgroundEnabled).toBe(true));

    jest.mocked(dismissSourceNotification).mockRejectedValueOnce(new Error('dismiss failed'));
    sessions = nodeSeekSessions('confirmed', '84');
    await act(async () => hook.rerender({}));
    await settleStartedRuntimeTasks(false);
    expect(hook.result.current.identityKeys.nodeseek).toBe('nodeseek:84');
    expect(hook.result.current.backgroundEnabled).toBe(false);
    expect(hook.result.current.state.sources.nodeseek).toEqual(stored.sources.nodeseek);

    appActive = true;
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(hook.result.current.backgroundEnabled).toBe(true));
    expect(dismissSourceNotification).toHaveBeenLastCalledWith('nodeseek', 'old-android-id', 'nodeseek:42');
    expect(hook.result.current.state.sources.nodeseek).toMatchObject({
      identityKey: 'nodeseek:84',
      baselineReady: false,
      deliveredIds: []
    });
    await settleStartedRuntimeTasks();
  });

  it('reconciles the persisted notification owner when an account switches back during a write', async () => {
    const stored = defaultNotificationState();
    stored.globalEnabled = true;
    stored.hasOptedIn = true;
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:known']
    };
    let persisted = JSON.stringify(stored);
    const blocked = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      if (JSON.parse(value).sources.nodeseek.identityKey === 'nodeseek:84') {
        started.resolve();
        await blocked.promise;
      }
      persisted = value;
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    let sessions = nodeSeekSessions('confirmed', '42');
    let appActive = false;
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(undefined, sessions, ['nodeseek', 'linuxdo', 'yaohuo']),
          appActive,
          remoteReady: false
        }),
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(hook.result.current.backgroundEnabled).toBe(true));
      sessions = nodeSeekSessions('confirmed', '84');
      await act(async () => hook.rerender({}));
      await started.promise;
      sessions = nodeSeekSessions('confirmed', '42');
      await act(async () => hook.rerender({}));
      blocked.resolve();
      await settleStartedRuntimeTasks(false);
      const beforeResume = (await loadNotificationState()).sources.nodeseek.identityKey;
      appActive = true;
      await act(async () => hook.rerender({}));
      await settleStartedRuntimeTasks(false);

      const scope = readNotificationDeliveryScope(await loadNotificationState(), 'nodeseek')!;
      const receipt = await recordNotificationDelivery('nodeseek', scope, ['reply:known'], {
        lastSuccessAt: '2026-11-20T00:00:00.000Z'
      });
      expect({
        beforeResume,
        visible: hook.result.current.state.sources.nodeseek.identityKey,
        persisted: receipt.state.sources.nodeseek.identityKey,
        canCommitDelivery: receipt.committed
      }).toEqual({
        beforeResume: 'nodeseek:42',
        visible: 'nodeseek:42',
        persisted: 'nodeseek:42',
        canCommitDelivery: true
      });
    } finally {
      blocked.resolve();
      await settleStartedRuntimeTasks();
    }
  });

  it('keeps a newer notification preference when an identity reconciliation read returns late', async () => {
    const store = jest.requireActual<typeof import('@/platform/notifications/notificationStore')>(
      '@/platform/notifications/notificationStore'
    );
    const initial = defaultNotificationState();
    initial.globalEnabled = true;
    initial.hasOptedIn = true;
    initial.sources.nodeseek = { ...initial.sources.nodeseek, identityKey: 'nodeseek:42', intentEnabled: true };
    let persisted = JSON.stringify(initial);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const written = Promise.withResolvers<void>();
    const returnWrite = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const returnRead = Promise.withResolvers<void>();
    const all = ['nodeseek', 'linuxdo', 'yaohuo'] as const;
    let sessions = nodeSeekSessions('confirmed', '42');
    let appActive = false;
    const hook = await renderHook(
      () =>
        useNotificationsRuntime({
          ...runtimeOptions(undefined, sessions, [...all]),
          appActive,
          remoteReady: false
        }),
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(hook.result.current.ready).toBe(true));
      jest.mocked(resetNotificationSourceIdentity).mockImplementationOnce(async (source, identity) => {
        const state = await store.resetNotificationSourceIdentity(source, identity);
        written.resolve();
        await returnWrite.promise;
        return state;
      });
      sessions = nodeSeekSessions('confirmed', '84');
      await act(async () => hook.rerender({}));
      await written.promise;
      appActive = true;
      await act(async () => hook.rerender({}));
      jest.mocked(loadNotificationState).mockImplementationOnce(async () => {
        const state = await store.loadNotificationState();
        read.resolve();
        await returnRead.promise;
        return state;
      });
      await act(async () => returnWrite.resolve());
      await read.promise;
      await act(async () => hook.result.current.setSourceEnabled('nodeseek', false));
      const saved = (await store.loadNotificationState()).sources.nodeseek;
      expect(saved.intentEnabled).toBe(false);
      await act(async () => returnRead.resolve());
      await settleStartedRuntimeTasks(false);
      expect(hook.result.current.state.sources.nodeseek).toMatchObject({
        identityKey: 'nodeseek:84',
        intentEnabled: false,
        deliveryGeneration: saved.deliveryGeneration
      });
    } finally {
      returnWrite.resolve();
      returnRead.resolve();
      await settleStartedRuntimeTasks();
    }
  });

  it('reconciles other sources and the latest account while an old account dismissal is blocked', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:known']
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    let releaseDismissal!: () => void;
    const dismissalBlocked = new Promise<void>((resolve) => {
      releaseDismissal = resolve;
    });
    let dismissalStarted!: () => void;
    const dismissalDidStart = new Promise<void>((resolve) => {
      dismissalStarted = resolve;
    });
    jest.mocked(dismissSourceNotification).mockImplementationOnce(async () => {
      dismissalStarted();
      await dismissalBlocked;
    });

    let sessions = nodeSeekSessions('confirmed', '42');
    const hook = await renderHook(
      () =>
        useNotificationsRuntime(
          runtimeOptions(
            jest.fn(() => true),
            sessions,
            ['nodeseek', 'linuxdo', 'yaohuo']
          )
        ),
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(hook.result.current.ready).toBe(true));

      const { linuxdo } = nodeSeekAndLinuxDoSessions();
      sessions = { ...nodeSeekSessions('confirmed', '84'), linuxdo };
      await act(async () => hook.rerender({}));
      await dismissalDidStart;
      await waitFor(() => expect(hook.result.current.state.sources.linuxdo.identityKey).toBe('linuxdo:84'));
      sessions = { ...nodeSeekSessions('confirmed', '126'), linuxdo };
      await act(async () => hook.rerender({}));
      await waitFor(() => expect(hook.result.current.state.sources.nodeseek.identityKey).toBe('nodeseek:126'));

      releaseDismissal();
      await settleStartedRuntimeTasks(false);

      const loaded = await loadNotificationState();
      expect(loaded.sources.nodeseek.identityKey).toBe('nodeseek:126');
      expect(loaded.sources.linuxdo.identityKey).toBe('linuxdo:84');
    } finally {
      releaseDismissal();
      await settleStartedRuntimeTasks();
    }
  });

  it('keeps the new aggregate notification request when the previous identity finishes cleanup', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek.identityKey = 'nodeseek:42';
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    let sessions = nodeSeekSessions('confirmed', '42');
    const enabled = ['nodeseek'] as const;
    const hook = await renderHook(() => useNotificationsRuntime(runtimeOptions(undefined, sessions, enabled)), {
      wrapper: QueryTestWrapper
    });
    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    const listKey = () =>
      forumQueryKeys.notificationList({
        source: 'all',
        identityKey: hook.result.current.identitySignature,
        unreadOnly: false
      });
    const oldKey = listKey();
    appQueryClient.setQueryData(oldKey, ['old notification']);

    let finishDismissal!: () => void;
    const dismissal = new Promise<void>((resolve) => (finishDismissal = resolve));
    jest.mocked(dismissSourceNotification).mockReturnValueOnce(dismissal);
    sessions = nodeSeekSessions('confirmed', '84');
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(dismissSourceNotification).toHaveBeenCalled());
    const newKey = listKey();
    expect(newKey).not.toEqual(oldKey);
    const cancel = jest.fn();
    let finishList!: (items: string[]) => void;
    const request = appQueryClient.fetchQuery({
      queryKey: newKey,
      queryFn: ({ signal }) => {
        signal.addEventListener('abort', cancel, { once: true });
        return new Promise<string[]>((resolve) => (finishList = resolve));
      }
    });
    const outcome = request.catch((error: unknown) => error);

    try {
      await act(async () => finishDismissal());
      await waitFor(() => expect(hook.result.current.state.sources.nodeseek.identityKey).toBe('nodeseek:84'));
      expect(appQueryClient.getQueryData(oldKey)).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
      finishList(['new notification']);
      await expect(outcome).resolves.toEqual(['new notification']);
      expect(appQueryClient.getQueryData(newKey)).toEqual(['new notification']);
    } finally {
      finishList(['new notification']);
      await outcome;
      await settleStartedRuntimeTasks();
    }
  });

  it('clears the previous account watermark after an explicit logout', async () => {
    const stored = defaultNotificationState();
    stored.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:42',
      baselineReady: true,
      deliveredIds: ['reply:known']
    };
    let persisted = JSON.stringify(stored);
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    appQueryClient.setQueryData(forumQueryKeys.notifications('nodeseek'), { items: ['cached'] });
    const aggregateKey = forumQueryKeys.notificationList({
      source: 'all',
      identityKey: 'nodeseek:42',
      unreadOnly: false
    });
    appQueryClient.setQueryData(aggregateKey, { items: ['private aggregate row'] });

    let sessions = nodeSeekSessions('confirmed');
    const hook = await renderHook(
      () =>
        useNotificationsRuntime(
          runtimeOptions(
            jest.fn(() => true),
            sessions,
            ['nodeseek']
          )
        ),
      { wrapper: QueryTestWrapper }
    );
    sessions = projectTestAccountSessions(createSiteSessionStates());
    await act(async () => hook.rerender({}));

    await waitFor(() => expect(hook.result.current.state.sources.nodeseek.identityKey).toBeUndefined());
    expect(hook.result.current.state.sources.nodeseek.deliveredIds).toEqual([]);
    expect(appQueryClient.getQueryData(forumQueryKeys.notifications('nodeseek'))).toBeUndefined();
    expect(appQueryClient.getQueryData(aggregateKey)).toBeUndefined();
    await settleStartedRuntimeTasks();
  });
});
