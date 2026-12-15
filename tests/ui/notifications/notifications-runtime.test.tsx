import { reportLinuxDoWebLogin } from '../reportLinuxDoWebLogin';
import { createLoginWebViewFixture } from '../account/loginWebViewFixture';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import {
  createTestSiteSession,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react-native';
import { actRejectAndWait, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { createRoot } from 'test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as Notifications from 'expo-notifications';
import { ToastAndroid } from 'react-native';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import { accountSessionSnapshotFromEvent, createAccountSessionSnapshot } from '@/domain/session/siteSessionState';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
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
  setSourceNotificationIntent,
  type NotificationState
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
import {
  privateConversationMessage,
  informationNotification,
  completeNotificationPage
} from '../../helpers/notificationFixtures';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { testForumUser } from '../../helpers/topicFixtures';

const mockLoginWebViews = createLoginWebViewFixture();
jest.mock('react-native-webview', () =>
  (require('../webViewMock') as typeof import('../webViewMock')).createWebViewMock({
    defaultTestID: 'notification-login-webview',
    onLayoutSync: (testID, record) => mockLoginWebViews.mount(testID, record)
  })
);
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

jest.mock('@react-native-async-storage/async-storage', () => require('../storageMock').createEmptyAsyncStorageMock());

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

const allNotificationSources = ['nodeseek', 'linuxdo', 'yaohuo'] as const;

type NotificationSourceStatePatch = Partial<NotificationState['sources'][NotificationSource]>;

function createNotificationState(
  overrides: Partial<Omit<NotificationState, 'sources'>> & {
    sources?: Partial<Record<NotificationSource, NotificationSourceStatePatch>>;
  } = {}
): NotificationState {
  const { sources, ...rest } = overrides;
  const state = { ...defaultNotificationState(), ...rest };
  if (sources) {
    for (const [source, patch] of Object.entries(sources) as [NotificationSource, NotificationSourceStatePatch][]) {
      state.sources[source] = { ...state.sources[source], ...patch };
    }
  }
  return state;
}

function mockNotificationPersistence(
  initial: NotificationState | null,
  onBeforeWrite?: (next: NotificationState, raw: string) => Promise<void> | void
) {
  let persisted: string | null = initial ? JSON.stringify(initial) : null;
  jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
    if (onBeforeWrite) await onBeforeWrite(JSON.parse(value) as NotificationState, value);
    persisted = value;
  });
  return () => JSON.parse(persisted!) as NotificationState;
}

type NotificationFlags = Partial<Pick<NotificationState, 'globalEnabled' | 'hasOptedIn'>>;

function nodeSeekNotificationState(patch: NotificationSourceStatePatch = {}, flags: NotificationFlags = {}) {
  return createNotificationState({ ...flags, sources: { nodeseek: { identityKey: 'nodeseek:42', ...patch } } });
}

function deliveredNodeSeekState(patch: NotificationSourceStatePatch = {}, flags: NotificationFlags = {}) {
  return nodeSeekNotificationState(
    { intentEnabled: true, baselineReady: true, deliveredIds: ['reply:known'], ...patch },
    flags
  );
}

function optedInNodeSeekState(patch: NotificationSourceStatePatch = {}) {
  return deliveredNodeSeekState({ deliveredIds: ['reply:old'], ...patch }, { globalEnabled: true, hasOptedIn: true });
}

function twoSiteNotificationState() {
  return createNotificationState({
    sources: { nodeseek: { identityKey: 'nodeseek:42' }, linuxdo: { identityKey: 'linuxdo:84' } }
  });
}

function nodeSeekUnreadResponse({ atMe = 0, reply = 0, message = 0 } = {}) {
  return Response.json({ atMe, reply, message });
}

function mockNodeSeekUnreadFetcher(counts: { atMe?: number; reply?: number; message?: number } = { reply: 1 }) {
  return jest.fn(async () => nodeSeekUnreadResponse(counts));
}

function actualNotificationStore() {
  return jest.requireActual<typeof import('@/platform/notifications/notificationStore')>(
    '@/platform/notifications/notificationStore'
  );
}

function actualNotificationWorker() {
  return jest.requireActual<typeof import('@/platform/notifications/notificationWorker')>(
    '@/platform/notifications/notificationWorker'
  );
}

function sampleReplyNotification(source: NotificationSource, id: string, actorName: string, unread = true) {
  return informationNotification({
    source,
    id,
    kind: 'reply' as const,
    actor: { name: actorName },
    title: unread ? 'A reply' : 'read sample',
    unread
  });
}

const sampleNodeSeekDigest = {
  title: 'NodeSeek' as const,
  body: 'Alice 发表了回复',
  data: { source: 'nodeseek' as const }
};

const sampleNodeSeekDigestId = 'wz-message-nodeseek-nodeseek%3A42';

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

function loggedInSiteSession<S extends 'nodeseek' | 'linuxdo' | 'yaohuo'>(site: S, id: string, username: string) {
  const url =
    site === 'nodeseek'
      ? `https://www.nodeseek.com/space/${id}`
      : site === 'linuxdo'
        ? `https://linux.do/u/${username}`
        : `https://yaohuo.me/bbs/userinfo.aspx?touserid=${id}`;
  return createTestSiteSession(site, {
    status: 'logged-in' as const,
    currentUser: { source: site, id, username, url }
  });
}

function nodeSeekSessions(identityTrust: 'confirmed' | 'unknown' | 'none', userId = '42') {
  const sessions = projectTestAccountSessions(
    createSiteSessionStates({ nodeseek: loggedInSiteSession('nodeseek', userId, 'alice') })
  );
  return {
    ...sessions,
    nodeseek: { ...sessions.nodeseek, canWrite: identityTrust === 'confirmed', identityTrust }
  };
}

function nodeSeekAndLinuxDoSessions() {
  const sessions = projectTestAccountSessions(
    createSiteSessionStates({
      nodeseek: loggedInSiteSession('nodeseek', '42', 'alice'),
      linuxdo: loggedInSiteSession('linuxdo', '84', 'bob')
    })
  );
  return {
    ...sessions,
    nodeseek: { ...sessions.nodeseek, canWrite: true, identityTrust: 'confirmed' as const },
    linuxdo: { ...sessions.linuxdo, canWrite: true, identityTrust: 'confirmed' as const }
  };
}

function defaultPrivateAccessAllowed(
  sessions: ReturnType<typeof projectTestAccountSessions>,
  source: NotificationSource,
  identityKey: string
) {
  const session = sessions[source];
  const userId = String(session.currentUser?.id || '').trim();
  return session.isLoggedIn && session.identityTrust === 'confirmed' && `${source}:${userId}` === identityKey;
}

function runtimeOptions(
  openSource: Parameters<typeof useNotificationsRuntime>[0]['openSource'] = jest.fn(() => true),
  sessions = projectTestAccountSessions(createSiteSessionStates()),
  enabledNotificationSources: readonly NotificationSource[] = []
) {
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
    privateAccessAllowed: (source: NotificationSource, identityKey: string) =>
      defaultPrivateAccessAllowed(sessions, source, identityKey),
    remoteReady: true,
    sessionEpochs: initialForumSessionEpochs,
    sessions
  };
}

function renderNotificationsHook(getOptions: () => Parameters<typeof useNotificationsRuntime>[0]) {
  return renderHook(() => useNotificationsRuntime(getOptions()), { wrapper: QueryTestWrapper });
}

type NotificationsRuntimeOverrides = Partial<Parameters<typeof useNotificationsRuntime>[0]>;

async function mountNotificationsRuntime(initial: NotificationsRuntimeOverrides = {}) {
  let currentOverrides: NotificationsRuntimeOverrides = { ...initial };
  const openSource = initial.openSource ?? jest.fn(() => true);
  const defaults = runtimeOptions(openSource);
  const getOptions = (): Parameters<typeof useNotificationsRuntime>[0] => {
    const sessions = currentOverrides.sessions ?? defaults.sessions;
    return {
      ...defaults,
      ...currentOverrides,
      sessions,
      privateAccessAllowed:
        currentOverrides.privateAccessAllowed ??
        ((source: NotificationSource, identityKey: string) =>
          defaultPrivateAccessAllowed(sessions, source, identityKey))
    };
  };
  const hook = await renderNotificationsHook(getOptions);
  const update = (patch: NotificationsRuntimeOverrides) => {
    currentOverrides = { ...currentOverrides, ...patch };
    return act(async () => hook.rerender(undefined));
  };
  return {
    hook,
    openSource,
    get current() {
      return hook.result.current;
    },
    update,
    async backgroundAndResume() {
      await update({ appActive: false });
      await update({ appActive: true });
    },
    rerender: () => act(async () => hook.rerender(undefined)),
    unmount: () => hook.unmount()
  };
}

function mountNodeSeekRuntime(overrides: Omit<NotificationsRuntimeOverrides, 'sessions'> = {}) {
  return mountNotificationsRuntime({
    sessions: nodeSeekSessions('confirmed'),
    enabledNotificationSources: ['nodeseek'],
    ...overrides
  });
}

async function awaitResponseListener() {
  await waitFor(() => expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalledTimes(1));
  return jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0];
}

function mockLastResponseSlot(initial: Notifications.NotificationResponse | null) {
  let latest = initial;
  jest.mocked(Notifications.getLastNotificationResponse).mockImplementation(() => latest);
  jest.mocked(Notifications.clearLastNotificationResponse).mockImplementation(() => {
    latest = null;
  });
  return {
    set: (next: Notifications.NotificationResponse | null) => {
      latest = next;
    }
  };
}

function mockBlockedDismissal() {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  jest.mocked(dismissSourceNotification).mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
  });
  return { started: started.promise, release: () => release.resolve() };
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
        currentUser: testForumUser('linuxdo', 'alice', 'alice')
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
          identity: testForumUser('linuxdo', 'alice', 'alice')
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
    const item: ForumNotification = privateConversationMessage('201', {
      source: 'linuxdo',
      id: 'pm:201',
      actor: { name: 'Bob' },
      title: '私信',
      unread: false
    });
    let committedAccount!: ReturnType<typeof useAccountRuntime>;
    function Harness() {
      const account = useAccountRuntime({
        initialAuthDeepLinkSettled: true,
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
        openAccountSurface: async (source, message, recovery) => {
          await createAccountSurfaceOpener(account)(source, message, recovery);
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
      expect(await view.findByTestId('custom-login-account-input')).toBeTruthy();
      expect(view.queryByText('检测登录')).toBeNull();
      expect(committedAccount.hosts.surfaces.linuxdo).toBe(true);
      const finishLogin = await mockLoginWebViews.submitFixtureCredentials('linuxdo', view, 'alice');
      expect(fetcher.mock.calls.filter(([url]) => url.includes('/t/201'))).toHaveLength(1);
      restored = true;
      await finishLogin({ outcome: 'discourse-session', userId: '7', username: 'alice' });
      const initialization = 'linuxdo-session-init-webview';
      const page = await view.findByTestId(initialization, { includeHiddenElements: true });
      await reportLinuxDoWebLogin(page, mockLoginWebViews.views.get(initialization)!.injectJavaScript.mock.calls);
      await waitFor(() => expect(committedAccount.hosts.surfaces.linuxdo).toBe(false));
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
      const runtime = await mountNodeSeekRuntime({ enabledNotificationSources: allNotificationSources });
      await settleStartedRuntimeTasks(false);
      expect(AsyncStorage.setItem).not.toHaveBeenCalled();
      expect(persisted).toBe(corrupted);
      expect(runtime.current.ready).toBe(false);
      expect(runtime.current.initializationError).toContain('存储');

      const repaired = optedInNodeSeekState({ deliveredIds: ['kept'] });
      persisted = JSON.stringify(repaired);
      await act(() => runtime.current.retryInitialization());
      expect(runtime.current).toMatchObject({ ready: true, initializationError: '', state: repaired });
      expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    }
  );

  it('retries failed storage restoration once and preserves the persisted watermark and settings', async () => {
    const stored = nodeSeekNotificationState(
      {
        intentEnabled: true,
        baselineReady: true,
        deliveredIds: ['old'],
        lastSuccessAt: '2026-09-15T00:00:00.000Z',
        unreadCount: 80
      },
      { hasOptedIn: true }
    );
    jest
      .mocked(AsyncStorage.getItem)
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValue(JSON.stringify(stored));
    const runtime = await mountNodeSeekRuntime({ enabledNotificationSources: allNotificationSources });
    await waitFor(() => expect(runtime.current.initializationError).toContain('存储'));
    await expect(runtime.current.setGlobalEnabled(true)).rejects.toThrow();
    await expect(runtime.current.setSourceEnabled('nodeseek', false)).rejects.toThrow();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    await act(async () => {
      const first = runtime.current.retryInitialization();
      expect(runtime.current.retryInitialization()).toBe(first);
      await first;
    });
    expect(runtime.current).toMatchObject({ ready: true, initializationError: '' });
    expect(runtime.current.state.sources.nodeseek).toEqual(stored.sources.nodeseek);
    expect(await loadNotificationState()).toEqual(stored);
  });

  it('keeps restored in-app messages available when permission probing throws', async () => {
    jest.mocked(notificationPermissionGranted).mockRejectedValue(new Error('permission unavailable'));
    const runtime = await mountNodeSeekRuntime();
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    expect(runtime.current.activeSources).toContain('nodeseek');
    expect(runtime.current).toMatchObject({ permission: 'unavailable', backgroundEnabled: false });
    expect(runtime.current.initializationError).toContain('权限');
    expect(presentSourceNotification).not.toHaveBeenCalled();
    const reads = jest.mocked(loadNotificationState).mock.calls.length;
    jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
    await actAndWait(() => runtime.current.retryInitialization());
    expect(runtime.current).toMatchObject({ permission: 'denied', initializationError: '' });
    expect(loadNotificationState).toHaveBeenCalledTimes(reads);
  });

  it('checks Android permission once at startup and revalidates revocation when returning to the App', async () => {
    jest
      .mocked(AsyncStorage.getItem)
      .mockResolvedValue(JSON.stringify(optedInNodeSeekState({ deliveredIds: ['old'] })));
    jest
      .mocked(notificationPermissionGranted)
      .mockResolvedValueOnce(true)
      .mockRejectedValue(new Error('transient permission read error'));
    const runtime = await mountNodeSeekRuntime({
      enabledNotificationSources: allNotificationSources,
      appActive: true,
      remoteReady: false
    });
    await settleStartedRuntimeTasks(false);
    expect(runtime.current).toMatchObject({ permission: 'granted', backgroundEnabled: true });
    expect(notificationPermissionGranted).toHaveBeenCalledTimes(1);

    jest.mocked(notificationPermissionGranted).mockResolvedValueOnce(false);
    await runtime.backgroundAndResume();
    await waitFor(() => expect(runtime.current.permission).toBe('denied'));
    expect(runtime.current).toMatchObject({ backgroundEnabled: false, initializationError: '' });
    expect(notificationPermissionGranted).toHaveBeenCalledTimes(2);

    await runtime.backgroundAndResume();
    await waitFor(() => expect(runtime.current.permission).toBe('unavailable'));
    expect(runtime.current.activeSources).toContain('nodeseek');
    expect(notificationPermissionGranted).toHaveBeenCalledTimes(3);

    jest.mocked(notificationPermissionGranted).mockResolvedValueOnce(true);
    await act(() => runtime.current.retryInitialization());
    expect(runtime.current).toMatchObject({ permission: 'granted', initializationError: '', backgroundEnabled: true });
    expect(notificationPermissionGranted).toHaveBeenCalledTimes(4);
  });

  it('clears an earlier permission error after the user successfully requests permission', async () => {
    jest.mocked(notificationPermissionGranted).mockRejectedValue(new Error('permission read failed'));
    jest.mocked(requestNotificationPermission).mockResolvedValue(true);
    const runtime = await mountNotificationsRuntime({ appActive: true });
    await waitFor(() => expect(runtime.current.initializationError).toContain('权限'));
    await actAndWait(() =>
      expect(runtime.current.setGlobalEnabled(true)).resolves.toEqual({ status: 'completed', granted: true })
    );
    expect(runtime.current).toMatchObject({ permission: 'granted', initializationError: '' });
    expectCalledOnce({ notificationPermissionGranted, requestNotificationPermission });
  });

  it('does not publish a late initialization after unmount', async () => {
    const pending = Promise.withResolvers<string | null>();
    jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(pending.promise);
    const runtime = await mountNotificationsRuntime();
    const before = runtime.current;
    await runtime.unmount();
    await act(async () => pending.resolve(JSON.stringify(defaultNotificationState())));
    expect(before.ready).toBe(false);
    expectNoCalls({ setItem: AsyncStorage.setItem, syncNotificationBackgroundRegistration });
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
      expectCalledOnce({ loadNotificationState, notificationPermissionGranted });
      await act(async () => pending.resolve(JSON.stringify(defaultNotificationState())));
      expect(latest).toMatchObject({ ready: true, permission: 'checking', backgroundEnabled: false });
      await act(async () => permission.resolve(false));
      expect(latest?.permission).toBe('denied');
      expect(loadNotificationState).toHaveBeenCalledTimes(1);
    } finally {
      permission.resolve(false);
      pending.resolve(JSON.stringify(defaultNotificationState()));
      await act(() => renderer.unmount());
    }
  });

  it('records restoration failure without starting notification reads', async () => {
    jest.mocked(loadNotificationState).mockRejectedValueOnce(new Error('storage PRIVATE_RESTORE'));
    const recordedEvents = captureDiagnosticEvents();
    try {
      const runtime = await mountNotificationsRuntime();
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
      expect(runtime.current.ready).toBe(false);
      expect(runNotificationBackgroundWorker).not.toHaveBeenCalled();
      expect(JSON.stringify(recordedEvents)).not.toContain('PRIVATE_RESTORE');
      await runtime.unmount();
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it('waits for the account surface barrier to close before exposing notification reads', async () => {
    mockNotificationPersistence(null);
    let barrierOpen = true;
    const sessions = nodeSeekAndLinuxDoSessions();
    const runtime = await mountNotificationsRuntime({
      sessions,
      enabledNotificationSources: ['nodeseek', 'linuxdo'],
      privateAccessAllowed: (source, identityKey) =>
        !(source === 'linuxdo' && barrierOpen) && defaultPrivateAccessAllowed(sessions, source, identityKey)
    });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    expect(runtime.current.identityKeys.linuxdo).toBe('linuxdo:84');
    expect(runtime.current.activeSources).toEqual(['nodeseek']);
    barrierOpen = false;
    await runtime.rerender();
    expect(runtime.current.activeSources).toEqual(['nodeseek', 'linuxdo']);
    await act(async () => {
      runtime.current.reportReadError('linuxdo', { kind: 'verification-required', message: '请验证' }, 0);
    });
    barrierOpen = true;
    await runtime.rerender();
    expect(runtime.current.activeSources).toEqual(['nodeseek', 'linuxdo']);
    expect(runtime.current.getReadBlock('linuxdo')?.kind).toBe('verification-required');
  });

  it('pauses Android registration during verification while keeping the affected route recoverable', async () => {
    mockNotificationPersistence(
      createNotificationState({
        globalEnabled: true,
        hasOptedIn: true,
        sources: { linuxdo: { identityKey: 'linuxdo:84', intentEnabled: true } }
      })
    );
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const sessions = nodeSeekAndLinuxDoSessions();
    let barrierOpen = false;
    const runtime = await mountNotificationsRuntime({
      sessions,
      enabledNotificationSources: ['linuxdo'],
      privateAccessAllowed: (source, identity) =>
        !barrierOpen && defaultPrivateAccessAllowed(sessions, source, identity)
    });

    await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
    await act(async () => {
      runtime.current.reportReadError('linuxdo', { kind: 'verification-required', message: '请验证' }, 0);
      barrierOpen = true;
      await runtime.hook.rerender(undefined);
    });
    expect(runtime.current).toMatchObject({ activeSources: ['linuxdo'], backgroundEnabled: false });
    expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(expect.anything(), true, []);

    barrierOpen = false;
    await act(async () => {
      runtime.current.clearReadBlock('linuxdo', 0);
      await runtime.hook.rerender(undefined);
    });
    await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
    expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(expect.anything(), true, ['linuxdo']);
  });

  it.each(['epoch', 'confirmed-login'] as const)(
    'releases only the current source read block after %s changes',
    async (change) => {
      mockNotificationPersistence(twoSiteNotificationState());
      const sessions = nodeSeekAndLinuxDoSessions();
      const epochs = { ...initialForumSessionEpochs };
      const runtime = await mountNotificationsRuntime({
        sessions,
        sessionEpochs: epochs,
        enabledNotificationSources: ['nodeseek', 'linuxdo']
      });
      await waitFor(() => expect(runtime.current.ready).toBe(true));
      await act(async () => {
        runtime.current.reportReadError('linuxdo', { kind: 'login-required', message: '请登录' }, epochs.linuxdo);
        runtime.current.reportReadError(
          'nodeseek',
          { kind: 'verification-required', message: '请验证' },
          epochs.nodeseek
        );
      });
      expect(runtime.current.getReadBlock('linuxdo')?.kind).toBe('login-required');
      await runtime.update(
        change === 'epoch'
          ? { sessionEpochs: { ...epochs, linuxdo: epochs.linuxdo + 1 } }
          : { sessions: { ...sessions, linuxdo: { ...sessions.linuxdo, lastVerifiedAt: '2026-09-07T00:00:00.000Z' } } }
      );
      expect(runtime.current.getReadBlock('linuxdo')).toBeUndefined();
      expect(runtime.current.getReadBlock('nodeseek')?.kind).toBe('verification-required');
      if (change === 'epoch') {
        await act(async () =>
          runtime.current.reportReadError(
            'linuxdo',
            { kind: 'login-required', message: '过期请求' },
            initialForumSessionEpochs.linuxdo
          )
        );
        expect(runtime.current.getReadBlock('linuxdo')).toBeUndefined();
      }
    }
  );

  it('pauses a challenged source while other foreground notification polling continues', async () => {
    useSnapshotClock();
    mockNotificationPersistence(null);
    let challenged = true;
    const fetcher = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('linux.do'))
        return challenged
          ? new Response('<title>Just a moment...</title>', { status: 403, headers: { 'content-type': 'text/html' } })
          : Response.json({ notifications: [] });
      return nodeSeekUnreadResponse();
    });
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekAndLinuxDoSessions(),
      enabledNotificationSources: ['nodeseek', 'linuxdo'],
      appActive: true,
      fetcher
    });
    await waitFor(() => expect(runtime.current.getReadBlock('linuxdo')?.kind).toBe('verification-required'));
    await act(async () => runtime.current.setCenterVisible(true));
    const linuxCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes('linux.do')).length;
    const nodeSeekCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes('nodeseek.com')).length;
    const beforeLinux = linuxCalls();
    const beforeNodeSeek = nodeSeekCalls();
    await actAndWait(() => jest.advanceTimersByTimeAsync(120_001));
    expect(linuxCalls()).toBe(beforeLinux);
    expect(nodeSeekCalls()).toBeGreaterThan(beforeNodeSeek);
    challenged = false;
    await act(async () => {
      runtime.current.clearReadBlock('linuxdo', initialForumSessionEpochs.linuxdo);
      await runtime.current.refreshSnapshots();
    });
    expect(linuxCalls()).toBe(beforeLinux + 1);
    expect(runtime.current.getReadBlock('linuxdo')).toBeUndefined();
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
    mockNotificationPersistence(nodeSeekNotificationState());
    const fetcher = mockNodeSeekUnreadFetcher({});
    const runtime = await mountNodeSeekRuntime({ appActive: true, contentSourcesReady: false, fetcher });

    expect(runtime.current.ready).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    expect(runNotificationBackgroundWorker).not.toHaveBeenCalled();
    expect(syncNotificationBackgroundRegistration).not.toHaveBeenCalled();
    expect(Notifications.addNotificationResponseReceivedListener).not.toHaveBeenCalled();
    await runtime.update({ contentSourcesReady: true });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalled();
  });

  it('preserves notification intent and delivery state through Reader recovery and failed import', async () => {
    mockLoadReader.mockRejectedValueOnce(new Error('disk unavailable'));
    mockImportReader.mockRejectedValueOnce(new Error('bad backup'));
    const stored = nodeSeekNotificationState(
      { intentEnabled: true, deliveredIds: ['previous-delivery'] },
      { globalEnabled: true }
    );
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(stored));
    const fetcher = mockNodeSeekUnreadFetcher({});
    const notify = jest.fn();
    const options = runtimeOptions(undefined, nodeSeekSessions('confirmed'));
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
    await actAndWait(() => expect(hook.result.current.reader.importBackup('bad')).rejects.toThrow('bad backup'));
    expectNoCalls({ fetcher, clearNotificationSourceForContentDisable, setItem: AsyncStorage.setItem });
    expect(hook.result.current.notifications.ready).toBe(false);
    const restored = createEmptyReaderState();
    restored.settings.contentSources = restored.settings.contentSources.map((entry) => ({
      ...entry,
      enabled: entry.source === 'nodeseek'
    }));
    mockImportReader.mockResolvedValueOnce(restored);
    await actAndWait(() => hook.result.current.reader.importBackup('restored'));
    await waitFor(() => expect(hook.result.current.notifications.ready).toBe(true));
    expect(hook.result.current.notifications.state.globalEnabled).toBe(true);
    expect(hook.result.current.notifications.state.sources.nodeseek.intentEnabled).toBe(true);
  });

  it.each(['rollback', 'commit', 'batched re-enable'] as const)(
    'suspends reads but only clears delivery after SQLite confirms a source change (%s)',
    async (outcome) => {
      const initial = createEmptyReaderState();
      mockLoadReader.mockResolvedValueOnce(initial);
      const write = Promise.withResolvers<ReaderChange>();
      mockCommitReader.mockReturnValueOnce(write.promise);
      const stored = deliveredNodeSeekState(
        { unreadCount: 4, notificationIdentifier: 'android-id' },
        { globalEnabled: true }
      );
      const readPersisted = mockNotificationPersistence(stored);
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
      expect(readPersisted().sources.nodeseek).toEqual(stored.sources.nodeseek);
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
        expect(readPersisted().sources.nodeseek).toEqual(stored.sources.nodeseek);
        expect(dismissSourceNotification).not.toHaveBeenCalledWith('nodeseek', 'android-id', 'nodeseek:42');
      } else {
        expect(readPersisted().sources.nodeseek).toMatchObject({ baselineReady: false, deliveredIds: [] });
        expect(
          jest.mocked(dismissSourceNotification).mock.calls.filter(([source]) => source === 'nodeseek')
        ).toHaveLength(1);
      }
    }
  );

  it('clears disabled content-source delivery state while preserving notification intent and trusted identity', async () => {
    mockNotificationPersistence(
      deliveredNodeSeekState(
        { lastSuccessAt: '2026-08-03T00:00:00Z', unreadCount: 4, notificationIdentifier: 'android-id' },
        { globalEnabled: true }
      )
    );

    const runtime = await mountNodeSeekRuntime({ enabledNotificationSources: [] });

    await waitFor(() => expect(runtime.current.ready).toBe(true));
    await settleStartedRuntimeTasks(false);
    await waitFor(() =>
      expect(runtime.current.state.sources.nodeseek).toEqual({
        intentEnabled: true,
        identityKey: 'nodeseek:42',
        deliveryGeneration: 1,
        baselineReady: false,
        deliveredIds: []
      })
    );
    expect(runtime.current).toMatchObject({ activeSources: [], unreadTotal: 0 });
    expect(dismissSourceNotification).toHaveBeenCalledWith('nodeseek', 'android-id', 'nodeseek:42');
  });

  it('cancels the previous aggregate notification owner without aborting the new enabled-set owner', async () => {
    mockNotificationPersistence(nodeSeekNotificationState());
    const runtime = await mountNodeSeekRuntime();
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    await waitFor(() => expect(syncNotificationBackgroundRegistration).toHaveBeenCalled());

    const oldKey = forumQueryKeys.notificationList({
      source: 'all',
      identityKey: runtime.current.identitySignature,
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
      await runtime.update({ enabledNotificationSources: [] });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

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
    mockNotificationPersistence(twoSiteNotificationState());
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekAndLinuxDoSessions(),
      enabledNotificationSources: ['nodeseek', 'linuxdo']
    });
    await waitFor(() => expect(runtime.current.activeSources).toEqual(['nodeseek', 'linuxdo']));
    await waitFor(() => expect(syncNotificationBackgroundRegistration).toHaveBeenCalled());
    await settleStartedRuntimeTasks(false);
    const cancelQueries = jest.spyOn(appQueryClient, 'cancelQueries');
    const removeQueries = jest.spyOn(appQueryClient, 'removeQueries');
    const dismissCount = jest.mocked(dismissSourceNotification).mock.calls.length;
    const workerCount = jest.mocked(runNotificationBackgroundWorker).mock.calls.length;
    const registrationCount = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;

    await runtime.update({ enabledNotificationSources: ['linuxdo', 'nodeseek'] });

    expect(runtime.current).toMatchObject({
      enabledNotificationSources: ['linuxdo', 'nodeseek'],
      activeSources: ['linuxdo', 'nodeseek']
    });
    expectNoCalls({ cancelQueries, removeQueries });
    expect(dismissSourceNotification).toHaveBeenCalledTimes(dismissCount);
    expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(workerCount);
    expect(syncNotificationBackgroundRegistration).toHaveBeenCalledTimes(registrationCount);
    cancelQueries.mockRestore();
    removeQueries.mockRestore();
  });

  it('reads only the newly added source without rereading a stable sibling', async () => {
    useSnapshotClock();
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(twoSiteNotificationState()));
    const fetcher = jest.fn(async (input: string | URL | Request) =>
      String(input).includes('nodeseek')
        ? nodeSeekUnreadResponse({ reply: 1 })
        : Response.json({ current_user: { username: 'bob', grouped_unread_notifications: { 2: 2 } } })
    );
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekAndLinuxDoSessions(),
      appActive: true,
      enabledNotificationSources: ['nodeseek'],
      fetcher
    });
    await waitFor(() => expect(runtime.current.unreadTotal).toBe(1));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await settleStartedRuntimeTasks(false);
    await runtime.update({ enabledNotificationSources: ['nodeseek', 'linuxdo'] });
    await waitFor(() => expect(runtime.current.activeSources).toContain('linuxdo'));
    await waitFor(() => expect(runtime.current.unreadTotal).toBe(3));

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('runs one source read and one persistence per ready, resume, and explicit refresh event', async () => {
    useSnapshotClock();
    jest
      .mocked(AsyncStorage.getItem)
      .mockResolvedValue(
        JSON.stringify(nodeSeekNotificationState({ intentEnabled: true }, { globalEnabled: true, hasOptedIn: true }))
      );
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const fetcher = mockNodeSeekUnreadFetcher();
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher, remoteReady: false });

    await waitFor(() => expect(runtime.current.activeSources).toEqual(['nodeseek']));
    expect(fetcher).not.toHaveBeenCalled();

    await runtime.update({ remoteReady: true });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1));
    await runtime.rerender();
    expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1);

    await runtime.backgroundAndResume();
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(2));

    await act(async () => runtime.current.refreshSnapshots());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(3));
  });

  it('persists the first fresh snapshot after remount without replaying the cached delivery', async () => {
    useSnapshotClock();
    const freshWrite = Promise.withResolvers<void>();
    const readPersisted = mockNotificationPersistence(
      nodeSeekNotificationState({ intentEnabled: true }, { globalEnabled: true, hasOptedIn: true }),
      async (next) => {
        if (next.sources.nodeseek.unreadCount === 7) await freshWrite.promise;
      }
    );
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const fresh = Promise.withResolvers<Response>();
    const unread = (atMe: number) => nodeSeekUnreadResponse({ atMe });
    const fetcher = jest.fn<Promise<Response>, []>().mockResolvedValueOnce(unread(2)).mockReturnValue(fresh.promise);
    const mount = () => mountNodeSeekRuntime({ appActive: true, fetcher });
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
      await waitFor(() => expect(replacement.current.unreadTotal).toBe(7));
      await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));
      expect(replacement.current.state.sources.nodeseek.unreadCount).toBe(2);
      expect(readPersisted().sources.nodeseek.unreadCount).toBe(2);
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1);
      await act(async () => freshWrite.resolve());
      await settleStartedRuntimeTasks(false);
      expect(replacement.current.state.sources.nodeseek.unreadCount).toBe(7);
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
    }
  });

  it('drops a late unread result after the same account starts a new session', async () => {
    const readPersisted = mockNotificationPersistence(nodeSeekNotificationState());
    const oldResponse = Promise.withResolvers<Response>();
    const newResponse = Promise.withResolvers<Response>();
    const response = (atMe: number) => nodeSeekUnreadResponse({ atMe });
    const fetcher = jest
      .fn<Promise<Response>, []>()
      .mockImplementationOnce(() => oldResponse.promise)
      .mockImplementation(() => newResponse.promise);
    let sessionEpochs = initialForumSessionEpochs;
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher, sessionEpochs });
    const persistedUnread = () => readPersisted().sources.nodeseek.unreadCount;
    try {
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      sessionEpochs = { ...sessionEpochs, nodeseek: initialForumSessionEpochs.nodeseek + 1 };
      await runtime.update({ sessionEpochs, sessions: nodeSeekSessions('confirmed') });
      await act(async () => oldResponse.resolve(response(97)));
      await settleStartedRuntimeTasks(false);
      expect({ badge: runtime.current.unreadTotal, stored: persistedUnread() }).toEqual({
        badge: 0,
        stored: undefined
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await act(async () => newResponse.resolve(response(2)));
      await waitFor(() => expect(persistedUnread()).toBe(2));
      expect(runtime.current.unreadTotal).toBe(2);
      expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1);

      const nextResponse = Promise.withResolvers<Response>();
      fetcher.mockImplementationOnce(() => nextResponse.promise);
      sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
      await runtime.update({ sessionEpochs });
      try {
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
        expect(runtime.current.unreadTotal).toBe(2);
      } finally {
        await act(async () => nextResponse.resolve(response(2)));
      }
    } finally {
      oldResponse.resolve(response(97));
      newResponse.resolve(response(2));
    }
  });

  it.each(['identity', 'epoch', 'background', 'resume', 'source-disabled', 'source-reenabled', 'unmount'] as const)(
    'does not resume a snapshot refresh after %s changes during cancellation',
    async (change) => {
      useSnapshotClock();
      mockNotificationPersistence(nodeSeekNotificationState());
      const fetcher = mockNodeSeekUnreadFetcher({});
      const runtime = await mountNodeSeekRuntime({
        appActive: true,
        fetcher,
        sessionEpochs: initialForumSessionEpochs
      });
      await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1));
      await settleStartedRuntimeTasks(false);
      await waitFor(() => expect(runtime.current.state.sources.nodeseek.identityKey).toBe('nodeseek:42'));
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
      let refresh: ReturnType<typeof runtime.current.refreshSnapshots> | undefined;
      try {
        await act(async () => {
          refresh = runtime.current.refreshSnapshots();
        });
        await waitFor(() => expect(snapshotCanceled).toBe(true));
        expect(cancel.mock.calls[0]?.[0]).toEqual({ queryKey: snapshotKey, exact: true });
        expect(otherSignals).toHaveLength(2);
        expect(otherSignals.every((signal) => !signal.aborted)).toBe(true);
        if (change === 'unmount') await runtime.unmount();
        else {
          const patch: NotificationsRuntimeOverrides =
            change === 'identity'
              ? { sessions: nodeSeekSessions('confirmed', '84') }
              : change === 'epoch'
                ? { sessionEpochs: { ...initialForumSessionEpochs, nodeseek: initialForumSessionEpochs.nodeseek + 1 } }
                : change === 'background' || change === 'resume'
                  ? { appActive: false }
                  : { enabledNotificationSources: [] };
          await runtime.update(patch);
          await settleStartedRuntimeTasks(false);
          if (change === 'source-reenabled' || change === 'resume') {
            await runtime.update(
              change === 'source-reenabled' ? { enabledNotificationSources: ['nodeseek'] } : { appActive: true }
            );
            await settleStartedRuntimeTasks(false);
          }
        }
        const readsBeforeResume = fetcher.mock.calls.length;
        await actResolveAndWait(resume, () => refresh);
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
      }
    }
  );

  it('does not replay a cached snapshot when an identity returns before its refetch completes', async () => {
    useSnapshotClock();
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(nodeSeekNotificationState()));
    let blockNextFetch = false;
    let releaseReturningIdentity: (() => void) | undefined;
    const fetcher = jest.fn(async () => {
      if (blockNextFetch) {
        blockNextFetch = false;
        await new Promise<void>((resolve) => {
          releaseReturningIdentity = resolve;
        });
      }
      return nodeSeekUnreadResponse({ reply: 1 });
    });
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekSessions('confirmed', '42'),
      enabledNotificationSources: ['nodeseek'],
      appActive: true,
      fetcher,
      remoteReady: false
    });

    await waitFor(() => expect(runtime.current.activeSources).toEqual(['nodeseek']));
    await runtime.update({ remoteReady: true });
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1));
    await runtime.update({ sessions: nodeSeekSessions('confirmed', '84') });
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));

    const previousFetchCount = fetcher.mock.calls.length;
    blockNextFetch = true;
    await runtime.update({ sessions: nodeSeekSessions('confirmed', '42') });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(previousFetchCount + 1));
    expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2);

    await act(async () => releaseReturningIdentity?.());
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(3));
  });

  it('waits for identity reset before reading and persisting its first snapshot', async () => {
    useSnapshotClock();
    const readPersisted = mockNotificationPersistence(nodeSeekNotificationState());
    let fetchCount = 0;
    const fetcher = jest.fn(async () => nodeSeekUnreadResponse({ reply: ++fetchCount === 1 ? 1 : 5 }));
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekSessions('confirmed', '42'),
      enabledNotificationSources: ['nodeseek'],
      appActive: true,
      fetcher
    });

    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(1));
    const dismissal = mockBlockedDismissal();

    await runtime.update({ sessions: nodeSeekSessions('confirmed', '84') });
    await dismissal.started;
    await act(async () => Promise.resolve());

    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => dismissal.release());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(readPersisted().sources.nodeseek).toEqual(
        expect.objectContaining({ identityKey: 'nodeseek:84', unreadCount: 5 })
      )
    );
  });

  it('keeps a rapidly re-enabled source operationally paused until its disable cleanup finishes', async () => {
    useSnapshotClock();
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    mockNotificationPersistence(optedInNodeSeekState({ unreadCount: 4, notificationIdentifier: 'node-digest' }));
    const fetcher = mockNodeSeekUnreadFetcher();
    const runtime = await mountNodeSeekRuntime({
      appActive: true,
      committedNotificationSources: { enabled: ['nodeseek'], disableCounts: {} },
      fetcher
    });

    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalled());
    const firstWorker = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
    fetcher.mockClear();
    jest.mocked(runNotificationBackgroundWorker).mockClear();
    jest.mocked(syncNotificationBackgroundRegistration).mockClear();

    const dismissPending = Promise.withResolvers<void>();
    jest.mocked(dismissSourceNotification).mockImplementation(async (source) => {
      if (source === 'nodeseek') await dismissPending.promise;
    });

    await runtime.update({ enabledNotificationSources: [] });
    expect(runtime.current.activeSources).not.toContain('nodeseek');
    await expect(firstWorker.sourceAllowed('nodeseek')).resolves.toBe(true);
    await expect(firstWorker.privateAccessAllowed!('nodeseek', 'nodeseek:42')).resolves.toBe(false);
    expect(dismissSourceNotification).not.toHaveBeenCalledWith('nodeseek', 'node-digest', 'nodeseek:42');
    await runtime.update({ committedNotificationSources: { enabled: [], disableCounts: {} } });
    expect(runtime.current.unreadTotal).toBe(0);
    await waitFor(() =>
      expect(dismissSourceNotification).toHaveBeenCalledWith('nodeseek', 'node-digest', 'nodeseek:42')
    );
    await expect(firstWorker.sourceAllowed('nodeseek')).resolves.toBe(false);
    expect(runtime.current.activeSources).not.toContain('nodeseek');

    await runtime.update({
      enabledNotificationSources: ['nodeseek'],
      committedNotificationSources: { enabled: ['nodeseek'], disableCounts: {} }
    });

    expect(runtime.current.activeSources).not.toContain('nodeseek');
    expectNoCalls({ fetcher, runNotificationBackgroundWorker });

    await act(async () => dismissPending.resolve());
    await settleStartedRuntimeTasks(false);
    await waitFor(() => expect(runtime.current.activeSources).toContain('nodeseek'));
    await waitFor(() => expect(runtime.current.state.sources.nodeseek.deliveredIds).toEqual([]));
  });

  it.each([
    { userId: '42', settingsReady: true },
    { userId: '84', settingsReady: true },
    { userId: '42', settingsReady: false }
  ])(
    'hands pending content-source cleanup to a replacement runtime (user $userId, settings ready $settingsReady)',
    async ({ userId, settingsReady }) => {
      useSnapshotClock();
      mockNotificationPersistence(optedInNodeSeekState({ unreadCount: 3, notificationIdentifier: 'old-digest' }));
      const dismissal = Promise.withResolvers<void>();
      jest.mocked(dismissSourceNotification).mockImplementationOnce(() => dismissal.promise);
      const old = await mountNotificationsRuntime({
        sessions: nodeSeekSessions('confirmed', '42'),
        enabledNotificationSources: allNotificationSources,
        committedNotificationSources: { enabled: allNotificationSources, disableCounts: {} }
      });
      try {
        await waitFor(() => expect(old.current.ready).toBe(true));
        await old.update({
          enabledNotificationSources: ['linuxdo', 'yaohuo'],
          committedNotificationSources: { enabled: ['linuxdo', 'yaohuo'], disableCounts: {} }
        });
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
        const fetcher = mockNodeSeekUnreadFetcher({ reply: 7 });
        const replacement = await mountNotificationsRuntime({
          sessions: nodeSeekSessions('confirmed', userId),
          enabledNotificationSources: allNotificationSources,
          contentSourcesReady: settingsReady,
          committedNotificationSources: { enabled: allNotificationSources, disableCounts: {} },
          appActive: true,
          fetcher
        });
        await waitFor(() => expect(replacement.current.state.sources.nodeseek.identityKey).toBe(identity));
        expect(replacement.current).toMatchObject({ ready: settingsReady, unreadTotal: 0 });
        expect(replacement.current.activeSources).not.toContain('nodeseek');
        expect(fetcher).not.toHaveBeenCalled();

        await act(async () => dismissal.resolve());
        await settleStartedRuntimeTasks(false);
        if (!settingsReady) await replacement.update({ contentSourcesReady: true });
        await waitFor(() => expect(replacement.current.unreadTotal).toBe(7));
        await waitFor(() => expect(replacement.current.state.sources.nodeseek.deliveryGeneration).toBe(1));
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
      }
    }
  );

  it('preserves a newer source preference while the post-cleanup store read is pending', async () => {
    const store = actualNotificationStore();
    mockNotificationPersistence(
      nodeSeekNotificationState({ intentEnabled: true }, { globalEnabled: true, hasOptedIn: true })
    );
    const runtime = await mountNodeSeekRuntime({ enabledNotificationSources: allNotificationSources });
    const release = Promise.withResolvers<void>();
    const reading = jest.fn();
    try {
      await waitFor(() => expect(runtime.current.ready).toBe(true));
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
      await act(async () => runtime.current.setSourceEnabled('nodeseek', false));
      expect(runtime.current.state.sources.nodeseek.deliveryGeneration).toBe(2);
      await act(async () => release.resolve());
      await settleStartedRuntimeTasks(false);
      expect(runtime.current.state.sources.nodeseek).toMatchObject({ intentEnabled: false, deliveryGeneration: 2 });
    } finally {
      await act(async () => release.resolve());
    }
  });

  it.each([1, 2])('can recover from %i failures to clean a disabled source', async (failures) => {
    mockNotificationPersistence(
      nodeSeekNotificationState(
        { intentEnabled: true, notificationIdentifier: 'old-android-id' },
        { globalEnabled: true, hasOptedIn: true }
      )
    );
    const runtime = await mountNodeSeekRuntime();
    await waitFor(() => expect(runtime.current.activeSources).toContain('nodeseek'));

    const dismiss = jest.mocked(dismissSourceNotification).mockResolvedValue(undefined);
    for (let attempt = 0; attempt < failures; attempt++) {
      dismiss.mockRejectedValueOnce(new Error('dismiss failed'));
    }
    await runtime.update({ enabledNotificationSources: [] });
    await settleStartedRuntimeTasks(false);

    const failedDismissIndex = dismiss.mock.calls.findIndex(([source]) => source === 'nodeseek');
    expect(failedDismissIndex).toBeGreaterThanOrEqual(0);
    await expect(dismiss.mock.results[failedDismissIndex]!.value).rejects.toThrow('dismiss failed');
    expect(runtime.current.activeSources).not.toContain('nodeseek');
    expect(runtime.current.state.sources.nodeseek.notificationIdentifier).toBe('old-android-id');

    await runtime.update({ enabledNotificationSources: ['nodeseek'] });
    await settleStartedRuntimeTasks(false);

    await waitFor(() => expect(dismiss.mock.calls.filter(([source]) => source === 'nodeseek')).toHaveLength(2));
    if (failures === 2) {
      expect(runtime.current.activeSources).not.toContain('nodeseek');
      const failure = runtime.current.sourceCleanupFailures?.nodeseek;
      expect(failure?.message).toContain('系统通知');
      const { pending: retry } = await actStart(() => failure!.retry());
      await settleStartedRuntimeTasks(false);
      await retry;
      expect(dismiss.mock.calls.filter(([source]) => source === 'nodeseek')).toHaveLength(3);
      await act(async () => failure!.retry());
      expect(dismiss.mock.calls.filter(([source]) => source === 'nodeseek')).toHaveLength(3);
    }
    await waitFor(() => expect(runtime.current.activeSources).toContain('nodeseek'));
    expect(dismissSourceNotification).toHaveBeenLastCalledWith('nodeseek', 'old-android-id', 'nodeseek:42');
    expect(runtime.current.state.sources.nodeseek.notificationIdentifier).toBeUndefined();
    expect(runtime.current.sourceCleanupFailures?.nodeseek).toBeUndefined();
  });

  it('keeps stored unread state without showing a native foreground toast', async () => {
    jest
      .mocked(AsyncStorage.getItem)
      .mockResolvedValue(JSON.stringify(createNotificationState({ sources: { nodeseek: { unreadCount: 1 } } })));
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);

    try {
      const runtime = await mountNotificationsRuntime({ enabledNotificationSources: ['nodeseek'] });

      await waitFor(() => expect(runtime.current.unreadTotal).toBe(1));
      expect(toast).not.toHaveBeenCalled();
      await settleStartedRuntimeTasks();
    } finally {
      toast.mockRestore();
    }
  });

  it('retains an authoritative unread hint across a read-only scan, remount and failed snapshots', async () => {
    const readPersisted = mockNotificationPersistence(
      nodeSeekNotificationState({ intentEnabled: true, baselineReady: true, unreadCount: 1 }, { globalEnabled: true })
    );
    await actualNotificationWorker().runNotificationBackgroundWorker({
      sources: ['nodeseek'],
      sourceAllowed: () => true,
      network: {
        restoreProxy: async () => undefined,
        probeAccess: async () => ({ identityKey: 'nodeseek:42', userId: '42' }),
        listPage: async () =>
          completeNotificationPage(
            Array.from({ length: 20 }, (_, index) =>
              sampleReplyNotification('nodeseek', `read-${index}`, 'fixture', false)
            )
          )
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
      const runtime = await mountNotificationsRuntime({
        sessions: nodeSeekAndLinuxDoSessions(),
        enabledNotificationSources: ['nodeseek'],
        appActive: true,
        fetcher: async () => new Response('snapshot unavailable', { status: 503 })
      });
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
      expect(runtime.current.unreadTotal).toBe(1);
      await runtime.unmount();
      await settleStartedRuntimeTasks();
    }
    expect(readPersisted().sources.nodeseek.unreadCount).toBe(1);
  });

  it('keeps identity keys stable when the session container changes without an identity change', async () => {
    const runtime = await mountNotificationsRuntime({
      sessions: projectTestAccountSessions(createSiteSessionStates())
    });
    const firstIdentityKeys = runtime.current.identityKeys;

    await runtime.update({ sessions: projectTestAccountSessions(createSiteSessionStates()) });

    expect(runtime.current.identityKeys).toBe(firstIdentityKeys);
  });

  it('opens a warm Android notification response once and clears it', async () => {
    const openSource = jest.fn(() => true);
    await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['nodeseek'] });

    const listener = await awaitResponseListener();
    const response = notificationResponse('nodeseek', 'warm-nodeseek', 1);

    await act(async () => {
      listener(response);
      listener(response);
    });

    expect(openSource).toHaveBeenCalledTimes(1);
    expect(openSource).toHaveBeenCalledWith('nodeseek');
    await waitFor(() => expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1));
  });

  it('opens a cold Android notification response once and clears duplicate delivery', async () => {
    const response = notificationResponse('linuxdo', 'cold-linuxdo', 2);
    jest.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
    const openSource = jest.fn(() => true);
    await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['linuxdo'] });

    await waitFor(() => expect(openSource).toHaveBeenCalledWith('linuxdo'));
    const listener = await awaitResponseListener();
    await act(async () => listener(response));

    expect(openSource).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1));
  });

  it.each(['unmount', 'replacement', 'not-ready', 'during cleanup'] as const)(
    'leaves the native response for the next listener (%s)',
    async (change) => {
      const open = jest.fn(() => true);
      const options = runtimeOptions(open, undefined, ['nodeseek']);
      const response = notificationResponse('nodeseek', 'next', 2);
      const hook = await renderHook(
        (ready: boolean) => {
          const runtime = useNotificationsRuntime({ ...options, contentSourcesReady: ready });
          React.useLayoutEffect(() => {
            if (ready || change !== 'during cleanup') return;
            jest.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
            jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.calls[0]![0](response);
          }, [ready]);
          return runtime;
        },
        { wrapper: QueryTestWrapper, initialProps: true }
      );
      const retired = await awaitResponseListener();
      if (change === 'unmount') await hook.unmount();
      else if (change === 'replacement') await renderNotificationsHook(() => options);
      else await hook.rerender(false);

      if (change !== 'during cleanup') {
        jest.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
        await act(async () => retired(response));
      }
      expectNoCalls({ open, clearLastNotificationResponse: Notifications.clearLastNotificationResponse });
      if (change === 'during cleanup' || change === 'not-ready') {
        await hook.rerender(true);
        await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
        expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('does not clear a newer native tap while opening an earlier one', async () => {
    const next = notificationResponse('linuxdo', 'next', 2);
    const openSource = jest
      .fn(() => true)
      .mockImplementationOnce(() => {
        jest.mocked(Notifications.getLastNotificationResponse).mockReturnValue(next);
        return true;
      });
    await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['nodeseek', 'linuxdo'] });
    const listener = await awaitResponseListener();
    await act(async () => listener(notificationResponse('nodeseek', 'first', 1)));
    expect(Notifications.clearLastNotificationResponse).not.toHaveBeenCalled();
    await act(async () => listener(next));
    expect(openSource.mock.calls).toEqual([['nodeseek'], ['linuxdo']]);
    expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'keeps the latest cold tap when queued events and a new tap interleave (early echo: %s)',
    async (earlyEcho) => {
      const cold = notificationResponse('linuxdo', 'cold-summary', 2);
      const older = notificationResponse('nodeseek', 'other-summary', 1);
      const fresh = notificationResponse('nodeseek', 'other-summary', 3);
      const lastResponse = mockLastResponseSlot(cold);
      const openSource = jest.fn(() => true);
      await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['linuxdo', 'nodeseek'] });
      await waitFor(() => expect(openSource).toHaveBeenCalledWith('linuxdo'));
      const listener = await awaitResponseListener();
      await act(async () => {
        // Expo stored the cold tap before these older JS events ran, and JS has already cleared that slot.
        listener(older);
        if (earlyEcho) listener(cold);
      });
      expect(openSource.mock.calls).toEqual([['linuxdo']]);
      await act(async () => {
        lastResponse.set(fresh);
        listener(fresh);
        listener(cold);
        listener(fresh);
      });
      expect(openSource.mock.calls).toEqual([['linuxdo'], ['nodeseek']]);
      await act(async () => {
        const repeat = notificationResponse('linuxdo', 'cold-summary', 1);
        lastResponse.set(repeat);
        listener(repeat);
      });
      expect(openSource.mock.calls).toEqual([['linuxdo'], ['nodeseek'], ['linuxdo']]);
      expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(3);
    }
  );

  it('opens distinct posts of the same digest slot at the same millisecond and deduplicates each echo', async () => {
    const slot = 'wz-message-linuxdo-0';
    const first = notificationResponse('linuxdo', slot, 1234, '1a6f339a-2513-4bd8-822a-04f577149174');
    const second = notificationResponse('linuxdo', slot, 1234, 'e154a117-8177-486f-8108-087aaa747227');
    const lastResponse = mockLastResponseSlot(first);
    const openSource = jest.fn(() => true);
    await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['linuxdo'] });
    await waitFor(() => expect(openSource).toHaveBeenCalledTimes(1));
    const listener = await awaitResponseListener();
    await act(async () => {
      lastResponse.set(second);
      listener(second);
      listener(first);
      listener(second);
    });
    expect(openSource.mock.calls).toEqual([['linuxdo'], ['linuxdo']]);
  });

  it.each(['warm', 'cold'] as const)(
    'clears a %s response for a disabled content source without opening it',
    async (kind) => {
      const response = notificationResponse('nodeseek', `${kind}-disabled`, 3);
      if (kind === 'cold') jest.mocked(Notifications.getLastNotificationResponse).mockReturnValue(response);
      const openSource = jest.fn(() => true);

      await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['linuxdo'] });

      const listener = await awaitResponseListener();
      if (kind === 'warm') await act(async () => listener(response));

      await waitFor(() => expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1));
      expect(openSource).not.toHaveBeenCalled();
    }
  );

  it('drops a deferred notification response when its source is disabled before navigation becomes ready', async () => {
    const openSource = jest.fn(() => false);
    const runtime = await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['nodeseek'] });
    const listener = await awaitResponseListener();
    await act(async () => listener(notificationResponse('nodeseek', 'deferred-disabled', 4)));
    expect(openSource).toHaveBeenCalledTimes(1);

    await runtime.update({ enabledNotificationSources: [] });
    await act(async () => runtime.current.onNavigationReady());
    expect(openSource).toHaveBeenCalledTimes(1);

    await runtime.update({ enabledNotificationSources: ['nodeseek'] });
    await act(async () => runtime.current.onNavigationReady());
    expect(openSource).toHaveBeenCalledTimes(1);
  });

  it.each(['new-response', 'navigation-error', 'unmount'] as const)(
    'retires a queued response after %s',
    async (completion) => {
      const openSource = jest.fn(() => true).mockReturnValueOnce(false);
      const runtime = await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['nodeseek'] });
      const listener = await awaitResponseListener();
      await act(async () => listener(notificationResponse('nodeseek', 'queued', 1)));
      const onReady = runtime.current.onNavigationReady;
      if (completion === 'new-response') {
        await act(async () => listener(notificationResponse('nodeseek', 'new-opened', 2)));
      } else if (completion === 'navigation-error') {
        openSource.mockImplementationOnce(() => {
          throw new Error('navigation failed');
        });
        expect(() => onReady()).toThrow('navigation failed');
      } else {
        await runtime.unmount();
      }
      await act(async () => {
        onReady();
        onReady();
      });
      expect(openSource).toHaveBeenCalledTimes(completion === 'unmount' ? 1 : 2);
    }
  );

  it.each(['success', 'deferred', 'error'] as const)(
    'keeps a newer queued response when the previous navigation returns %s reentrantly',
    async (completion) => {
      const openSource = jest.fn(() => true).mockReturnValueOnce(false);
      const runtime = await mountNotificationsRuntime({
        openSource,
        enabledNotificationSources: ['nodeseek', 'linuxdo']
      });
      const listener = await awaitResponseListener();
      await act(async () => listener(notificationResponse('nodeseek', 'previous-queued', 1)));
      openSource.mockImplementationOnce(() => {
        openSource.mockReturnValueOnce(false);
        listener(notificationResponse('linuxdo', 'new-queued', 2));
        if (completion === 'error') throw new Error('previous navigation failed');
        return completion !== 'deferred';
      });
      if (completion === 'error') {
        expect(() => runtime.current.onNavigationReady()).toThrow('previous navigation failed');
      } else {
        await act(async () => runtime.current.onNavigationReady());
      }
      await act(async () => runtime.current.onNavigationReady());
      await act(async () => runtime.current.onNavigationReady());
      expect(openSource.mock.calls).toEqual([['nodeseek'], ['nodeseek'], ['linuxdo'], ['linuxdo']]);
    }
  );

  it.each(['opened', 'disabled', 'superseded', 'unmount', 'error'] as const)(
    'settles a queued notification response once when navigation is %s',
    async (completion) => {
      const openSource = jest.fn(() => false);
      const recordedEvents = captureDiagnosticEvents();
      try {
        const runtime = await mountNotificationsRuntime({ openSource, enabledNotificationSources: ['nodeseek'] });
        const listener = await awaitResponseListener();
        await act(async () => listener(notificationResponse('nodeseek', 'PRIVATE_RESPONSE', 5)));
        const traceId = recordedEvents.find(
          (event) => event.operation === 'notification-response' && event.phase === 'intent'
        )?.traceId;
        expect(traceId).toEqual(expect.any(String));
        const finishes = () => recordedEvents.filter((event) => event.traceId === traceId && event.phase === 'finish');
        expect(finishes()).toEqual([]);
        if (completion === 'opened') {
          openSource.mockReturnValue(true);
          await act(async () => runtime.current.onNavigationReady());
          await act(async () => runtime.current.onNavigationReady());
          expect(openSource).toHaveBeenCalledTimes(2);
        } else if (completion === 'disabled') {
          await runtime.update({ enabledNotificationSources: [] });
          await act(async () => runtime.current.onNavigationReady());
          expect(openSource).toHaveBeenCalledTimes(1);
        } else if (completion === 'superseded') {
          await act(async () => listener(notificationResponse('nodeseek', 'PRIVATE_NEW_RESPONSE', 6)));
        } else if (completion === 'error') {
          openSource.mockImplementation(() => {
            throw new Error('PRIVATE_NAVIGATION');
          });
          expect(() => runtime.current.onNavigationReady()).toThrow('PRIVATE_NAVIGATION');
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
    const runtime = await mountNotificationsRuntime();
    await waitFor(() => expect(runtime.current.ready).toBe(true));

    await actAndWait(() => runtime.current.setGlobalEnabled(true));

    expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
    expect(runtime.current).toMatchObject({
      state: { globalEnabled: true, hasOptedIn: true },
      permission: 'denied',
      backgroundEnabled: false
    });
    expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(
      expect.objectContaining({ globalEnabled: true, hasOptedIn: true }),
      false,
      []
    );
  });

  it.each(['granted', 'denied', 'native-error', 'native-error-after-probe-failure', 'storage-error'] as const)(
    'handles first Android notification opt-in for %s while keeping persisted intent and background reconciliation consistent',
    async (outcome) => {
      useSnapshotClock();
      const readPersisted = mockNotificationPersistence(nodeSeekNotificationState());
      if (outcome === 'native-error-after-probe-failure') {
        jest.mocked(notificationPermissionGranted).mockRejectedValueOnce(new Error('startup probe failed'));
      } else {
        jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
      }

      const sessions =
        outcome === 'native-error-after-probe-failure'
          ? projectTestAccountSessions(createSiteSessionStates())
          : nodeSeekSessions('confirmed');
      const runtime = await mountNotificationsRuntime({ sessions, enabledNotificationSources: allNotificationSources });
      await waitFor(() => expect(runtime.current.ready).toBe(true));
      await waitFor(() =>
        expect(runtime.current.permission).toBe(
          outcome === 'native-error-after-probe-failure' ? 'unavailable' : 'denied'
        )
      );
      jest.mocked(syncNotificationBackgroundRegistration).mockClear();
      jest.mocked(requestNotificationPermission).mockClear();

      if (outcome === 'granted') jest.mocked(requestNotificationPermission).mockResolvedValueOnce(true);
      else if (outcome === 'denied') jest.mocked(requestNotificationPermission).mockResolvedValueOnce(false);
      else if (outcome === 'native-error' || outcome === 'native-error-after-probe-failure') {
        jest.mocked(requestNotificationPermission).mockRejectedValueOnce(new Error('native permission bridge failed'));
      } else {
        jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
      }

      if (outcome === 'storage-error') {
        await actAndWait(() => expect(runtime.current.setGlobalEnabled(true)).rejects.toThrow('disk full'));
        expect(requestNotificationPermission).not.toHaveBeenCalled();
        expect(runtime.current.state).toMatchObject({ globalEnabled: false, hasOptedIn: false });
        expect(readPersisted()).toMatchObject({ globalEnabled: false, hasOptedIn: false });
        return;
      }

      const enableOutcome = await act(() => runtime.current.setGlobalEnabled(true));

      expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
      expect(readPersisted()).toMatchObject({
        globalEnabled: true,
        hasOptedIn: true,
        androidPermissionRequestStarted: true,
        sources: {
          nodeseek: expect.objectContaining({ intentEnabled: true }),
          linuxdo: expect.objectContaining({ intentEnabled: true }),
          yaohuo: expect.objectContaining({ intentEnabled: true })
        }
      });
      expect(runtime.current.ready).toBe(true);

      if (outcome === 'granted') {
        expect(enableOutcome).toEqual({ status: 'completed', granted: true });
        expect(runtime.current).toMatchObject({
          permission: 'granted',
          initializationError: '',
          backgroundEnabled: true
        });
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
      expect(runtime.current.backgroundEnabled).toBe(false);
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
        expect(runtime.current).toMatchObject({ permission: 'denied', initializationError: '' });
        return;
      }

      expect(runtime.current).toMatchObject({
        permission: 'unavailable',
        initializationError: '系统通知权限读取失败，请重试；站内消息仍可使用。'
      });

      // Repeatedly toggling must not re-trigger first-time authorization prompt.
      await act(async () => {
        await runtime.current.setGlobalEnabled(false);
        await runtime.current.setGlobalEnabled(true);
      });
      expect(requestNotificationPermission).toHaveBeenCalledTimes(1);

      // Retrying initialization re-reads permission and clears the error on success.
      jest.mocked(notificationPermissionGranted).mockResolvedValueOnce(true);
      await actAndWait(() => runtime.current.retryInitialization());
      expect(runtime.current).toMatchObject({
        permission: 'granted',
        initializationError: '',
        backgroundEnabled: outcome !== 'native-error-after-probe-failure'
      });
    }
  );

  it.each(['after-unmount', 'while-superseded'] as const)(
    'does not let a replaced runtime instance revoke the new runtime background registration when its old permission request rejects (%s)',
    async (replacementMode) => {
      mockNotificationPersistence(nodeSeekNotificationState());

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
          if (trackingRevocations && taskRegistered && !shouldRun) revocationsAfterNewRegistration += 1;
          taskRegistered = shouldRun;
          return shouldRun;
        });

      const oldPermissionRequest = Promise.withResolvers<boolean>();
      jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
      jest.mocked(requestNotificationPermission).mockReturnValueOnce(oldPermissionRequest.promise);

      const sessions = nodeSeekSessions('confirmed');
      const mount = () => mountNotificationsRuntime({ sessions, enabledNotificationSources: allNotificationSources });
      const oldRuntime = await mount();
      try {
        await waitFor(() => expect(oldRuntime.current).toMatchObject({ ready: true, permission: 'denied' }));

        const { pending: oldEnablePromise } = await actStart(() => oldRuntime.current.setGlobalEnabled(true));
        await waitFor(() => expect(requestNotificationPermission).toHaveBeenCalledTimes(1));

        if (replacementMode === 'after-unmount') await oldRuntime.unmount();

        // Fresh root runtime mounts with permission granted and registers the background task.
        jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
        const newRuntime = await mount();
        await waitFor(() => expect(newRuntime.current.backgroundEnabled).toBe(true));
        await waitFor(() => expect(taskRegistered).toBe(true));

        trackingRevocations = true;
        const syncCallsBeforeOldRejection = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;

        // The stale permission request from the old runtime now throws/rejects.
        await actRejectAndWait(
          oldPermissionRequest,
          () => expect(oldEnablePromise).resolves.toEqual({ status: 'invalidated' }),
          new Error('native permission bridge failed')
        );

        expect(revocationsAfterNewRegistration).toBe(0);
        expect(taskRegistered).toBe(true);
        expect(jest.mocked(syncNotificationBackgroundRegistration).mock.calls).toHaveLength(
          syncCallsBeforeOldRejection
        );
        expect(newRuntime.current).toMatchObject({
          permission: 'granted',
          backgroundEnabled: true,
          initializationError: ''
        });
      } finally {
        oldPermissionRequest.resolve(false);
      }
    }
  );

  it.each(['during-channel-creation', 'after-os-request', 'before-background-registration'] as const)(
    'handles runtime replacement at %s with explicit outcomes, single-flight OS permission, and active-only background registration',
    async (replacementPoint) => {
      const pendingMarkWrite = Promise.withResolvers<void>();
      let blockMarkWrite = false;
      let markWriteEntered = false;
      const readPersisted = mockNotificationPersistence(nodeSeekNotificationState(), async (next) => {
        if (blockMarkWrite && next.androidPermissionRequestStarted === true) {
          markWriteEntered = true;
          await pendingMarkWrite.promise;
        }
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
      const mount = () => mountNotificationsRuntime({ sessions, enabledNotificationSources: allNotificationSources });
      const oldRuntime = await mount();
      try {
        await waitFor(() => expect(oldRuntime.current).toMatchObject({ ready: true, permission: 'denied' }));
        jest.mocked(syncNotificationBackgroundRegistration).mockClear();

        const { pending: oldOperation } = await actStart(() => oldRuntime.current.setGlobalEnabled(true));

        if (replacementPoint === 'during-channel-creation') {
          await waitFor(() => expect(ensureMessageNotificationChannel).toHaveBeenCalledTimes(1));
          expect(requestNotificationPermission).not.toHaveBeenCalled();
          expect(readPersisted()).toMatchObject({
            globalEnabled: true,
            hasOptedIn: true,
            androidPermissionRequestStarted: false
          });

          // Replace runtime BEFORE OS permission call is issued.
          const newRuntime = await mount();
          await waitFor(() => expect(newRuntime.current.ready).toBe(true));
          expect(newRuntime.current.state).toMatchObject({
            globalEnabled: true,
            hasOptedIn: true,
            androidPermissionRequestStarted: false
          });

          const syncCallsBeforeOldChannel = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;
          await act(async () => {
            channelPending.resolve();
            expect(await oldOperation).toEqual({ status: 'invalidated' });
          });
          expect(requestNotificationPermission).not.toHaveBeenCalled();
          expect(readPersisted().androidPermissionRequestStarted).toBe(false);
          expect(jest.mocked(syncNotificationBackgroundRegistration).mock.calls).toHaveLength(
            syncCallsBeforeOldChannel
          );

          // User-initiated action on the new runtime triggers exactly 1 OS permission request.
          const newOutcome = await act(() => newRuntime.current.requestPermission());
          expect(newOutcome).toEqual({ status: 'completed', granted: true });
          expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
          expect(readPersisted()).toMatchObject({
            globalEnabled: true,
            hasOptedIn: true,
            androidPermissionRequestStarted: true
          });
          expect(newRuntime.current.backgroundEnabled).toBe(true);
          expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(
            expect.objectContaining({ globalEnabled: true, hasOptedIn: true, androidPermissionRequestStarted: true }),
            true,
            ['nodeseek']
          );
          return;
        }

        if (replacementPoint === 'after-os-request') {
          await waitFor(() => expect(requestNotificationPermission).toHaveBeenCalledTimes(1));
          await waitFor(() => expect(readPersisted().androidPermissionRequestStarted).toBe(true));

          // Replace runtime AFTER OS permission request is issued while OS prompt is still pending.
          const newRuntime = await mount();
          await waitFor(() => expect(newRuntime.current.ready).toBe(true));
          expect(newRuntime.current.state).toMatchObject({
            globalEnabled: true,
            hasOptedIn: true,
            androidPermissionRequestStarted: true
          });

          // Even if the new runtime triggers a permission request while the first OS call is still pending,
          // process-wide single-flight keeps total OS permission requests at 1.
          const syncCallsBeforeSettlement = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;
          await act(async () => {
            osPermissionPending.resolve(false);
            expect(await oldOperation).toEqual({ status: 'invalidated' });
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
        const newRuntime = await mount();
        await waitFor(() => expect(newRuntime.current).toMatchObject({ ready: true, backgroundEnabled: true }));
        const syncCallsBeforeOldSettles = jest.mocked(syncNotificationBackgroundRegistration).mock.calls.length;

        await act(async () => {
          pendingMarkWrite.resolve();
          expect(await oldOperation).toEqual({ status: 'invalidated' });
        });
        expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
        expect(jest.mocked(syncNotificationBackgroundRegistration).mock.calls).toHaveLength(syncCallsBeforeOldSettles);
        expect(readPersisted()).toMatchObject({
          globalEnabled: true,
          hasOptedIn: true,
          androidPermissionRequestStarted: true
        });
      } finally {
        channelPending.resolve();
        osPermissionPending.resolve(false);
        pendingMarkWrite.resolve();
      }
    }
  );

  it('reuses the process-wide in-flight OS permission call when a replacement runtime requests permission before settlement', async () => {
    const pendingMarkWrite = Promise.withResolvers<void>();
    let markWriteStarted = false;
    const readPersisted = mockNotificationPersistence(nodeSeekNotificationState(), async (next) => {
      if (next.androidPermissionRequestStarted === true && !markWriteStarted) {
        markWriteStarted = true;
        await pendingMarkWrite.promise;
      }
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
    const sharedOsRequest = Promise.withResolvers<boolean>();
    jest.mocked(requestNotificationPermission).mockReturnValueOnce(sharedOsRequest.promise);

    const sessions = nodeSeekSessions('confirmed');
    const mount = () => mountNotificationsRuntime({ sessions, enabledNotificationSources: allNotificationSources });
    const oldRuntime = await mount();
    try {
      await waitFor(() => expect(oldRuntime.current.ready).toBe(true));
      const { pending: oldOp } = await actStart(() => oldRuntime.current.setGlobalEnabled(true));
      await waitFor(() => expect(requestNotificationPermission).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(markWriteStarted).toBe(true));

      // Replacement runtime mounts while old OS call is still pending and markWrite has not persisted yet.
      const newRuntime = await mount();
      await waitFor(() => expect(newRuntime.current.ready).toBe(true));
      expect(newRuntime.current.state.androidPermissionRequestStarted).toBe(false);

      // User initiates permission request on the new runtime: joins process-wide single-flight (total OS calls stays 1!).
      const { pending: newOp } = await actStart(() => newRuntime.current.requestPermission());
      expect(requestNotificationPermission).toHaveBeenCalledTimes(1);

      await act(async () => {
        pendingMarkWrite.resolve();
        sharedOsRequest.resolve(true);
        const [oldOutcome, newOutcome] = await Promise.all([oldOp, newOp]);
        expect(oldOutcome).toEqual({ status: 'invalidated' });
        expect(newOutcome).toEqual({ status: 'completed', granted: true });
      });

      expectCalledOnce({ requestNotificationPermission, ensureMessageNotificationChannel });
      expect(newRuntime.current).toMatchObject({ permission: 'granted', backgroundEnabled: true });
      expect(readPersisted()).toMatchObject({
        globalEnabled: true,
        hasOptedIn: true,
        androidPermissionRequestStarted: true
      });
    } finally {
      pendingMarkWrite.resolve();
      sharedOsRequest.resolve(false);
    }
  });

  it.each(['system-settled-first', 'granted-after-replacement', 'marker-write-failed'] as const)(
    'does not repeat an Android permission request and lets the current runtime settle it after %s',
    async (scenario) => {
      const markerRelease = Promise.withResolvers<void>();
      const osRequest = Promise.withResolvers<boolean>();
      let markerWrites = 0;
      let granted = false;
      const readPersisted = mockNotificationPersistence(nodeSeekNotificationState(), async (next) => {
        if (next.androidPermissionRequestStarted && ++markerWrites === 1) {
          if (scenario === 'marker-write-failed') throw new Error('storage unavailable');
          if (scenario === 'system-settled-first') await markerRelease.promise;
        }
      });
      jest.mocked(notificationPermissionGranted).mockImplementation(async () => granted);
      jest.mocked(requestNotificationPermission).mockReturnValueOnce(osRequest.promise);
      const renderRuntime = () => mountNodeSeekRuntime({ appActive: true });
      const first = await renderRuntime();
      try {
        await waitFor(() => expect(first.current.ready).toBe(true));
        const { pending: firstRequest } = await actStart(() => first.current.setGlobalEnabled(true));
        await waitFor(() => expect(markerWrites).toBe(1));
        expect(requestNotificationPermission).toHaveBeenCalledTimes(1);

        if (scenario !== 'granted-after-replacement') {
          await act(async () => osRequest.resolve(false));
          if (scenario === 'marker-write-failed') await act(async () => void (await firstRequest));
        } else {
          expect(readPersisted().androidPermissionRequestStarted).toBe(true);
        }
        const replacement = await renderRuntime();
        await waitFor(() => expect(replacement.current.ready).toBe(true));
        expect(replacement.current.permission).toBe('denied');

        if (scenario === 'granted-after-replacement') {
          granted = true;
          await act(async () => osRequest.resolve(true));
          await waitFor(() =>
            expect(replacement.current).toMatchObject({ permission: 'granted', backgroundEnabled: true })
          );
        } else {
          const { pending: replacementRequest } = await actStart(() => replacement.current.requestPermission());
          markerRelease.resolve();
          await actAndWait(() => Promise.all([firstRequest, replacementRequest]));
        }

        expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
        expect(readPersisted().androidPermissionRequestStarted).toBe(true);
      } finally {
        markerRelease.resolve();
        osRequest.resolve(false);
      }
    }
  );

  it('keeps androidPermissionRequestStarted false when channel preparation fails before OS permission is issued and allows retry', async () => {
    const readPersisted = mockNotificationPersistence(nodeSeekNotificationState());
    jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
    jest
      .mocked(ensureMessageNotificationChannel)
      .mockRejectedValueOnce(new Error('channel creation failed'))
      .mockResolvedValueOnce(undefined);
    jest.mocked(requestNotificationPermission).mockResolvedValueOnce(true);

    const runtime = await mountNodeSeekRuntime({ enabledNotificationSources: allNotificationSources });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    const firstOutcome = await act(() => runtime.current.setGlobalEnabled(true));
    expect(firstOutcome).toEqual({ status: 'permission-read-failed' });
    expect(requestNotificationPermission).not.toHaveBeenCalled();
    expect(readPersisted()).toMatchObject({
      globalEnabled: true,
      hasOptedIn: true,
      androidPermissionRequestStarted: false
    });
    expect(runtime.current).toMatchObject({ permission: 'unavailable', backgroundEnabled: false });

    const retryOutcome = await act(() => runtime.current.requestPermission());
    expect(retryOutcome).toEqual({ status: 'completed', granted: true });
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1);
    expect(readPersisted()).toMatchObject({
      globalEnabled: true,
      hasOptedIn: true,
      androidPermissionRequestStarted: true
    });
    expect(runtime.current).toMatchObject({ permission: 'granted', backgroundEnabled: true });
  });

  it.each(['global', 'source'] as const)(
    'retries a failed Android digest dismissal on resume after disabling %s notifications',
    async (scope) => {
      mockNotificationPersistence(
        nodeSeekNotificationState(
          { intentEnabled: true, notificationIdentifier: 'old-android-id' },
          { globalEnabled: true, hasOptedIn: true }
        )
      );
      jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
      const runtime = await mountNodeSeekRuntime({
        enabledNotificationSources: allNotificationSources,
        appActive: true,
        remoteReady: false
      });
      await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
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
            ? runtime.current.setGlobalEnabled(false)
            : runtime.current.setSourceEnabled('nodeseek', false);
        await expect(disable).rejects.toBe(failure);
      });
      expect(dismissSourceNotification).toHaveBeenCalledWith('nodeseek', 'old-android-id', 'nodeseek:42');
      expect(runtime.current.backgroundEnabled).toBe(false);
      expect((await loadNotificationState()).sources.nodeseek.notificationIdentifier).toBe('old-android-id');

      await runtime.backgroundAndResume();
      await waitFor(async () =>
        expect((await loadNotificationState()).sources.nodeseek.notificationIdentifier).toBeUndefined()
      );
      expect(dismissSourceNotificationExact).toHaveBeenCalledTimes(1);
      expect(dismissSourceNotificationExact).toHaveBeenCalledWith('old-android-id');

      await runtime.backgroundAndResume();
      await settleStartedRuntimeTasks(false);
      expect(dismissSourceNotificationExact).toHaveBeenCalledTimes(1);
    }
  );

  it('settles both in-memory identifiers when disabled source dismissals finish together', async () => {
    mockNotificationPersistence(
      createNotificationState({
        sources: { nodeseek: { notificationIdentifier: 'old-n' }, linuxdo: { notificationIdentifier: 'old-l' } }
      })
    );
    const release = Promise.withResolvers<void>();
    jest.mocked(dismissSourceNotificationExact).mockImplementation(() => release.promise);
    const runtime = await mountNodeSeekRuntime({
      enabledNotificationSources: ['nodeseek', 'linuxdo'],
      remoteReady: false
    });
    await waitFor(() => expect(dismissSourceNotificationExact).toHaveBeenCalledTimes(2));
    await act(async () => release.resolve());
    await waitFor(async () => {
      const state = await loadNotificationState();
      expect(state.sources.nodeseek.notificationIdentifier).toBeUndefined();
      expect(state.sources.linuxdo.notificationIdentifier).toBeUndefined();
    });
    expect(runtime.current.state.sources.nodeseek.notificationIdentifier).toBeUndefined();
    expect(runtime.current.state.sources.linuxdo.notificationIdentifier).toBeUndefined();
  });

  it('settles a cold disabled digest without clearing a replacement after the user re-enables delivery', async () => {
    mockNotificationPersistence(
      nodeSeekNotificationState(
        { intentEnabled: false, baselineReady: false, deliveredIds: [], notificationIdentifier: 'old-android-id' },
        { globalEnabled: true, hasOptedIn: true }
      )
    );
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const dismissal = Promise.withResolvers<void>();
    jest.mocked(dismissSourceNotificationExact).mockReturnValueOnce(dismissal.promise);
    const runtime = await mountNodeSeekRuntime({
      enabledNotificationSources: allNotificationSources,
      remoteReady: false
    });
    try {
      await waitFor(() => expect(dismissSourceNotificationExact).toHaveBeenCalledWith('old-android-id'));
      await act(async () => {
        await runtime.current.setSourceEnabled('nodeseek', true);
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
      await waitFor(() => expect(runtime.current.state.sources.nodeseek.notificationIdentifier).toBe('new-android-id'));
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        notificationIdentifier: 'new-android-id',
        deliveredIds: ['new', 'baseline'],
        intentEnabled: true
      });
      expect(dismissSourceNotificationExact).toHaveBeenCalledTimes(1);
    } finally {
      dismissal.resolve();
    }
  });

  it('retains the trusted identity, cache, and delivery watermark while identity is unknown', async () => {
    mockNotificationPersistence(deliveredNodeSeekState());
    const notificationCache = { items: ['cached'] };
    appQueryClient.setQueryData(forumQueryKeys.notifications('nodeseek'), notificationCache);
    const fetcher = jest.fn();

    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekSessions('unknown'),
      enabledNotificationSources: ['nodeseek'],
      fetcher
    });

    await waitFor(() => expect(runtime.current.identityKeys.nodeseek).toBe('nodeseek:42'));
    expect(runtime.current.activeSources).not.toContain('nodeseek');
    expect(runtime.current.state.sources.nodeseek.deliveredIds).toEqual(['reply:known']);
    expect(appQueryClient.getQueryData(forumQueryKeys.notifications('nodeseek'))).toBe(notificationCache);
    expect(dismissSourceNotification).not.toHaveBeenCalledWith('nodeseek', expect.anything(), expect.anything());
    expect(fetcher).not.toHaveBeenCalled();
  });

  function renderYaohuoDeliveryRuntime(fetcher: Fetcher) {
    jest
      .mocked(runNotificationBackgroundWorker)
      .mockImplementation(actualNotificationWorker().runNotificationBackgroundWorker);
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    mockNotificationPersistence(
      createNotificationState({
        globalEnabled: true,
        sources: { yaohuo: { intentEnabled: true, identityKey: 'yaohuo:7', baselineReady: true } }
      })
    );
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({ yaohuo: loggedInSiteSession('yaohuo', '7', 'alice') })
    );
    return mountNotificationsRuntime({ sessions, enabledNotificationSources: ['yaohuo'], appActive: true, fetcher });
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
    const runtime = await renderYaohuoDeliveryRuntime(fetcher);
    await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(1));
    expect(runtime.current.unreadTotal).toBe(1);
    expect((await loadNotificationState()).sources.yaohuo).toMatchObject({ unreadCount: 1, deliveredIds: [] });
    expect(presentSourceNotification).not.toHaveBeenCalled();
    const onePass = Array.from({ length: 65 }, (_, i) => i + 1);
    expect(requestedPages).toEqual(onePass);

    unreadPage = 60;
    await actAndWait(() => runtime.current.refreshSnapshots());
    await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(2));
    expect(requestedPages).toEqual([...onePass, ...onePass]);
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
    expect((await loadNotificationState()).sources.yaohuo).toMatchObject({ unreadCount: 1, deliveredIds: ['60'] });

    unreadPage = 1;
    brokenTail = true;
    await actAndWait(() => runtime.current.refreshSnapshots());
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
    const runtime = await renderYaohuoDeliveryRuntime(fetcher);
    try {
      await waitFor(() => expect(reconcileSourceNotificationSlots).toHaveBeenCalledTimes(1));
      unread = false;
      await actAndWait(() => runtime.current.refreshSnapshots());
      await waitFor(() => expect(runtime.current.unreadTotal).toBe(0));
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
    const readPersisted = mockNotificationPersistence(optedInNodeSeekState());
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher: mockNodeSeekUnreadFetcher() });

    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalled());
    await waitFor(() => expect(runtime.current.unreadTotal).toBe(1));
    await waitFor(() => expect(readPersisted().sources.nodeseek.unreadCount).toBe(1));
    expect(runNotificationBackgroundWorker).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }));
    const dependencies = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
    jest.mocked(dismissSourceNotification).mockClear();
    await dependencies.system.presentDigest(
      'nodeseek',
      sampleNodeSeekDigest,
      sampleNodeSeekDigestId,
      async () => undefined
    );
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
    await dependencies.system.dismissDigest(sampleNodeSeekDigestId);
    expect(dismissSourceNotificationExact).toHaveBeenCalledWith(sampleNodeSeekDigestId);
    expect(dismissSourceNotification).not.toHaveBeenCalled();
    await dependencies.system.reconcileDigests('nodeseek', 'nodeseek:42', sampleNodeSeekDigestId);
    expect(reconcileSourceNotificationSlots).toHaveBeenCalledWith('nodeseek', 'nodeseek:42', sampleNodeSeekDigestId);
  });

  it('checks the active delivery identity and current account permission for the foreground worker', async () => {
    useSnapshotClock();
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(optedInNodeSeekState()));
    const privateAccessAllowed = jest.fn(() => true);

    await mountNodeSeekRuntime({ appActive: true, fetcher: mockNodeSeekUnreadFetcher(), privateAccessAllowed });

    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalled());
    const { privateAccessAllowed: canDeliver } = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
    await expect(canDeliver?.('nodeseek', 'nodeseek:84')).resolves.toBe(false);
    privateAccessAllowed.mockClear();
    await expect(canDeliver?.('nodeseek', 'nodeseek:42')).resolves.toBe(true);
    expect(privateAccessAllowed).toHaveBeenCalledWith('nodeseek', 'nodeseek:42', 'settled-session');

    privateAccessAllowed.mockReturnValue(false);
    await expect(canDeliver?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
  });

  it.each(['rerun', 'cleanup', 'epoch', 'identity', 'disable', 'unmount', 'permission'] as const)(
    'coalesces repeated foreground deliveries and respects %s before the next run',
    async (change) => {
      useSnapshotClock();
      jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
      mockNotificationPersistence(nodeSeekNotificationState({ intentEnabled: true }, { globalEnabled: true }));
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof runNotificationBackgroundWorker>>>();
      const pendingRerun = Promise.withResolvers<Awaited<ReturnType<typeof runNotificationBackgroundWorker>>>();
      const pendingCleanup = Promise.withResolvers<void>();
      const nextSessionSnapshot = Promise.withResolvers<Response>();
      let waitingForNextSession = false;
      const unread = () => nodeSeekUnreadResponse({ reply: 1 });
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
      const runtime = await mountNodeSeekRuntime({
        appActive: true,
        fetcher: jest.fn(async () => (waitingForNextSession ? nextSessionSnapshot.promise : unread()))
      });
      try {
        await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1));
        for (let index = 0; index < 8; index += 1) {
          await actAndWait(() => runtime.current.refreshSnapshots());
          await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(index + 2));
        }
        expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1);
        if (change === 'epoch') {
          waitingForNextSession = true;
          await runtime.update({ sessionEpochs: { ...initialForumSessionEpochs, nodeseek: 1 } });
        } else if (change === 'identity') {
          await runtime.update({ sessions: nodeSeekSessions('confirmed', '84'), appActive: false });
        } else if (change === 'disable') {
          await actAndWait(() => runtime.current.setSourceEnabled('nodeseek', false));
        } else if (change === 'unmount') {
          await act(async () => runtime.unmount());
        } else if (change === 'permission') {
          jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
          await runtime.backgroundAndResume();
          await waitFor(() => expect(runtime.current.permission).toBe('denied'));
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
            await actAndWait(() => runtime.current.refreshSnapshots());
            await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(index + 10));
          }
          expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(2);
          await act(async () =>
            pendingRerun.resolve({ status: 'success', delivered: 0, failedSources: 0, timedOut: false })
          );
          await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(3));
        }
      } finally {
        pending.resolve({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
        pendingRerun.resolve({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
        pendingCleanup.resolve();
        nextSessionSnapshot.resolve(unread());
      }
    }
  );

  it('delivers changed message IDs from both sources after one coalesced rerun with unchanged unread totals', async () => {
    useSnapshotClock();
    const actual = actualNotificationWorker();
    const sources = ['nodeseek', 'linuxdo'] as const;
    mockNotificationPersistence(
      createNotificationState({
        globalEnabled: true,
        sources: {
          nodeseek: { identityKey: 'nodeseek:42', intentEnabled: true, baselineReady: true, deliveredIds: ['known'] },
          linuxdo: { identityKey: 'linuxdo:84', intentEnabled: true, baselineReady: true, deliveredIds: ['known'] }
        }
      })
    );
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const acknowledgment = Promise.withResolvers<void>();
    let messageId = 'first';
    jest.mocked(presentSourceNotification).mockImplementation(async (_source, _digest, identifier) => {
      await acknowledgment.promise;
      return identifier;
    });
    const listPage = jest.fn(async (source: NotificationSource) =>
      completeNotificationPage([sampleReplyNotification(source, messageId, `${source}-${messageId}`)])
    );
    jest.mocked(runNotificationBackgroundWorker).mockImplementation((dependencies) =>
      actual.runNotificationBackgroundWorker({
        ...dependencies,
        network: { ...dependencies.network, listPage }
      })
    );
    const fetcher = jest.fn(async (input: string | URL | Request) =>
      String(input).includes('nodeseek')
        ? nodeSeekUnreadResponse({ reply: 1 })
        : Response.json({ current_user: { username: 'bob', grouped_unread_notifications: { 2: 1 } } })
    );
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekAndLinuxDoSessions(),
      enabledNotificationSources: sources,
      appActive: true,
      fetcher
    });
    try {
      await waitFor(() => expect(presentSourceNotification).toHaveBeenCalled());
      await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes(2));
      for (let index = 0; index < 8; index += 1) {
        await actAndWait(() => runtime.current.refreshSnapshots());
        await waitFor(() => expect(recordNotificationSnapshot).toHaveBeenCalledTimes((index + 2) * 2));
      }
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1);
      expect(runtime.current.unreadTotal).toBe(2);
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
    }
  });

  it('holds Android registration and delivery until a provisional read handoff commits', async () => {
    const actual = actualNotificationWorker();
    mockNotificationPersistence(optedInNodeSeekState({ deliveredIds: ['known'] }));
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const listPage = jest.fn(async () =>
      completeNotificationPage([sampleReplyNotification('nodeseek', 'new-reply', 'Fixture')])
    );
    jest
      .mocked(runNotificationBackgroundWorker)
      .mockImplementation((dependencies) =>
        actual.runNotificationBackgroundWorker({ ...dependencies, network: { ...dependencies.network, listPage } })
      );
    const sessions = nodeSeekSessions('confirmed');
    let handoffPending = true;
    const runtime = await mountNotificationsRuntime({
      sessions,
      enabledNotificationSources: ['nodeseek'],
      appActive: true,
      fetcher: mockNodeSeekUnreadFetcher(),
      privateAccessAllowed: (source, identity, access) =>
        (access !== 'settled-session' || !handoffPending) && defaultPrivateAccessAllowed(sessions, source, identity)
    });
    await waitFor(() => expect(runtime.current.unreadTotal).toBe(1));
    await settleStartedRuntimeTasks(false);
    expect(runtime.current).toMatchObject({ activeSources: ['nodeseek'], backgroundEnabled: false });
    expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(expect.anything(), true, []);
    expectNoCalls({ listPage, presentSourceNotification });
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual(['known']);

    handoffPending = false;
    await runtime.rerender();
    await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
    expect(syncNotificationBackgroundRegistration).toHaveBeenLastCalledWith(expect.anything(), true, ['nodeseek']);
    await waitFor(() => expect(presentSourceNotification).toHaveBeenCalledTimes(1));
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toContain('new-reply');
  });

  it('does not suppress foreground delivery when snapshot persistence fails', async () => {
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(optedInNodeSeekState()));
    jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage unavailable'));

    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher: mockNodeSeekUnreadFetcher() });

    await waitFor(() =>
      expect(runNotificationBackgroundWorker).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }))
    );
    await waitFor(() => expect(runtime.current.unreadTotal).toBe(1));
  });

  it('still presents an Android notification while the message center is visible', async () => {
    useSnapshotClock();
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(optedInNodeSeekState()));
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher: mockNodeSeekUnreadFetcher() });

    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalled());
    const dependencies = jest.mocked(runNotificationBackgroundWorker).mock.calls[0]![0];
    await act(async () => {
      runtime.current.setCenterVisible(true);
    });

    await expect(
      dependencies.system.presentDigest('nodeseek', sampleNodeSeekDigest, sampleNodeSeekDigestId, async () => undefined)
    ).resolves.toBe(sampleNodeSeekDigestId);
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
  });

  it('clears the previous account watermark after a confirmed account switch', async () => {
    mockNotificationPersistence(deliveredNodeSeekState({ unreadCount: 7 }));
    appQueryClient.setQueryData(forumQueryKeys.notifications('nodeseek'), { items: ['cached'] });

    let sessions = nodeSeekSessions('confirmed');
    const seenUnreadTotals: number[] = [];
    const hook = await renderHook(
      () => {
        const runtime = useNotificationsRuntime(runtimeOptions(undefined, sessions, ['nodeseek']));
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
  });

  it('retains the old dismissal owner on account change and retries it on resume', async () => {
    const stored = optedInNodeSeekState({ deliveredIds: ['reply:known'], notificationIdentifier: 'old-android-id' });
    mockNotificationPersistence(stored);
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekSessions('confirmed', '42'),
      enabledNotificationSources: ['nodeseek'],
      appActive: false,
      remoteReady: false
    });
    await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));

    jest.mocked(dismissSourceNotification).mockRejectedValueOnce(new Error('dismiss failed'));
    await runtime.update({ sessions: nodeSeekSessions('confirmed', '84') });
    await settleStartedRuntimeTasks(false);
    expect(runtime.current.identityKeys.nodeseek).toBe('nodeseek:84');
    expect(runtime.current.backgroundEnabled).toBe(false);
    expect(runtime.current.state.sources.nodeseek).toEqual(stored.sources.nodeseek);

    await runtime.update({ appActive: true });
    await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
    expect(dismissSourceNotification).toHaveBeenLastCalledWith('nodeseek', 'old-android-id', 'nodeseek:42');
    expect(runtime.current.state.sources.nodeseek).toMatchObject({
      identityKey: 'nodeseek:84',
      baselineReady: false,
      deliveredIds: []
    });
  });

  it('reconciles the persisted notification owner when an account switches back during a write', async () => {
    const blocked = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    mockNotificationPersistence(optedInNodeSeekState({ deliveredIds: ['reply:known'] }), async (next) => {
      if (next.sources.nodeseek.identityKey === 'nodeseek:84') {
        started.resolve();
        await blocked.promise;
      }
    });
    jest.mocked(notificationPermissionGranted).mockResolvedValue(true);
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekSessions('confirmed', '42'),
      enabledNotificationSources: allNotificationSources,
      appActive: false,
      remoteReady: false
    });
    try {
      await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
      await runtime.update({ sessions: nodeSeekSessions('confirmed', '84') });
      await started.promise;
      await runtime.update({ sessions: nodeSeekSessions('confirmed', '42') });
      blocked.resolve();
      await settleStartedRuntimeTasks(false);
      const beforeResume = (await loadNotificationState()).sources.nodeseek.identityKey;
      await runtime.update({ appActive: true });
      await settleStartedRuntimeTasks(false);

      const scope = readNotificationDeliveryScope(await loadNotificationState(), 'nodeseek')!;
      const receipt = await recordNotificationDelivery('nodeseek', scope, ['reply:known'], {
        lastSuccessAt: '2026-11-20T00:00:00.000Z'
      });
      expect({
        beforeResume,
        visible: runtime.current.state.sources.nodeseek.identityKey,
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
    }
  });

  it('keeps a newer notification preference when an identity reconciliation read returns late', async () => {
    const store = actualNotificationStore();
    mockNotificationPersistence(
      nodeSeekNotificationState({ intentEnabled: true }, { globalEnabled: true, hasOptedIn: true })
    );
    const written = Promise.withResolvers<void>();
    const returnWrite = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const returnRead = Promise.withResolvers<void>();
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekSessions('confirmed', '42'),
      enabledNotificationSources: [...allNotificationSources],
      appActive: false,
      remoteReady: false
    });
    try {
      await waitFor(() => expect(runtime.current.ready).toBe(true));
      jest.mocked(resetNotificationSourceIdentity).mockImplementationOnce(async (source, identity) => {
        const state = await store.resetNotificationSourceIdentity(source, identity);
        written.resolve();
        await returnWrite.promise;
        return state;
      });
      await runtime.update({ sessions: nodeSeekSessions('confirmed', '84') });
      await written.promise;
      await runtime.update({ appActive: true });
      jest.mocked(loadNotificationState).mockImplementationOnce(async () => {
        const state = await store.loadNotificationState();
        read.resolve();
        await returnRead.promise;
        return state;
      });
      await act(async () => returnWrite.resolve());
      await read.promise;
      await act(async () => runtime.current.setSourceEnabled('nodeseek', false));
      const saved = (await store.loadNotificationState()).sources.nodeseek;
      expect(saved.intentEnabled).toBe(false);
      await act(async () => returnRead.resolve());
      await settleStartedRuntimeTasks(false);
      expect(runtime.current.state.sources.nodeseek).toMatchObject({
        identityKey: 'nodeseek:84',
        intentEnabled: false,
        deliveryGeneration: saved.deliveryGeneration
      });
    } finally {
      returnWrite.resolve();
      returnRead.resolve();
    }
  });

  it('reconciles other sources and the latest account while an old account dismissal is blocked', async () => {
    mockNotificationPersistence(deliveredNodeSeekState());
    const dismissal = mockBlockedDismissal();
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekSessions('confirmed', '42'),
      enabledNotificationSources: allNotificationSources
    });
    try {
      await waitFor(() => expect(runtime.current.ready).toBe(true));

      const { linuxdo } = nodeSeekAndLinuxDoSessions();
      await runtime.update({ sessions: { ...nodeSeekSessions('confirmed', '84'), linuxdo } });
      await dismissal.started;
      await waitFor(() => expect(runtime.current.state.sources.linuxdo.identityKey).toBe('linuxdo:84'));
      await runtime.update({ sessions: { ...nodeSeekSessions('confirmed', '126'), linuxdo } });
      await waitFor(() => expect(runtime.current.state.sources.nodeseek.identityKey).toBe('nodeseek:126'));

      dismissal.release();
      await settleStartedRuntimeTasks(false);

      const loaded = await loadNotificationState();
      expect(loaded.sources.nodeseek.identityKey).toBe('nodeseek:126');
      expect(loaded.sources.linuxdo.identityKey).toBe('linuxdo:84');
    } finally {
      dismissal.release();
    }
  });

  it('keeps the new aggregate notification request when the previous identity finishes cleanup', async () => {
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(nodeSeekNotificationState()));
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekSessions('confirmed', '42'),
      enabledNotificationSources: ['nodeseek']
    });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    const listKey = () =>
      forumQueryKeys.notificationList({
        source: 'all',
        identityKey: runtime.current.identitySignature,
        unreadOnly: false
      });
    const oldKey = listKey();
    appQueryClient.setQueryData(oldKey, ['old notification']);

    const dismissal = Promise.withResolvers<void>();
    jest.mocked(dismissSourceNotification).mockReturnValueOnce(dismissal.promise);
    await runtime.update({ sessions: nodeSeekSessions('confirmed', '84') });
    await waitFor(() => expect(dismissSourceNotification).toHaveBeenCalled());
    const newKey = listKey();
    expect(newKey).not.toEqual(oldKey);
    const cancel = jest.fn();
    const pendingList = Promise.withResolvers<string[]>();
    const request = appQueryClient.fetchQuery({
      queryKey: newKey,
      queryFn: ({ signal }) => {
        signal.addEventListener('abort', cancel, { once: true });
        return pendingList.promise;
      }
    });
    const outcome = request.catch((error: unknown) => error);

    try {
      await act(async () => dismissal.resolve());
      await waitFor(() => expect(runtime.current.state.sources.nodeseek.identityKey).toBe('nodeseek:84'));
      expect(appQueryClient.getQueryData(oldKey)).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
      pendingList.resolve(['new notification']);
      await expect(outcome).resolves.toEqual(['new notification']);
      expect(appQueryClient.getQueryData(newKey)).toEqual(['new notification']);
    } finally {
      pendingList.resolve(['new notification']);
      await outcome;
    }
  });

  it('clears the previous account watermark after an explicit logout', async () => {
    mockNotificationPersistence(deliveredNodeSeekState());
    appQueryClient.setQueryData(forumQueryKeys.notifications('nodeseek'), { items: ['cached'] });
    const aggregateKey = forumQueryKeys.notificationList({
      source: 'all',
      identityKey: 'nodeseek:42',
      unreadOnly: false
    });
    appQueryClient.setQueryData(aggregateKey, { items: ['private aggregate row'] });

    const runtime = await mountNodeSeekRuntime();
    await runtime.update({ sessions: projectTestAccountSessions(createSiteSessionStates()) });

    await waitFor(() => expect(runtime.current.state.sources.nodeseek.identityKey).toBeUndefined());
    expect(runtime.current.state.sources.nodeseek.deliveredIds).toEqual([]);
    expect(appQueryClient.getQueryData(forumQueryKeys.notifications('nodeseek'))).toBeUndefined();
    expect(appQueryClient.getQueryData(aggregateKey)).toBeUndefined();
  });
});
