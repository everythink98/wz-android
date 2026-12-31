import { unexpectedFetch } from '../../helpers/unexpectedFetch';
import { testAccountNavigation } from '../account/testAccountNavigation';
import { reportLinuxDoWebLogin } from '../reportLinuxDoWebLogin';
import { createLoginWebViewFixture } from '../account/loginWebViewFixture';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import {
  createLoggedInSession,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react-native';
import { actRejectAndWait, actStart, actAndWait, actResolveAndWait, waitForState } from '../../helpers/actAndWait';
import { createRoot } from 'test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as Notifications from 'expo-notifications';
import { ToastAndroid } from 'react-native';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import { createNotificationReadReceipt } from '@/features/notifications/notificationReadReceipt';
import { endForumWrites, forumWrites } from '@/forum/forumWrites';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { systemProxy } from '../account/loginRuntimeFixture';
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
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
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
import {
  type NotificationWorkerDependencies,
  runNotificationBackgroundWorker
} from '@/platform/notifications/notificationWorker';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { useReaderRuntime } from '@/app/useReaderRuntime';
import {
  createEmptyReaderState,
  applyReaderSettings,
  type ReaderChange,
  type ReaderState
} from '@/domain/reader/readerRecordState';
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
  runNotificationBackgroundWorker: jest.fn()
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
      rememberChatDeliveryWork: store.rememberChatDeliveryWork,
      clearForContentDisable: store.clearNotificationSourceForContentDisable
    }
  };
});

const syncRegistration = jest.mocked(syncNotificationBackgroundRegistration);
const permissionRequest = jest.mocked(requestNotificationPermission);
const probePermission = jest.mocked(notificationPermissionGranted);
const backgroundWorker = jest.mocked(runNotificationBackgroundWorker);
const recordSnapshot = jest.mocked(recordNotificationSnapshot);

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

function expectRegistration(
  eligibleSources: NotificationSource[],
  flags: { permissionGranted: boolean; shouldRun: boolean }
) {
  expect(syncRegistration).toHaveBeenLastCalledWith({ eligibleSources, ...flags });
}
function optInState(androidPermissionRequestStarted: boolean) {
  return { globalEnabled: true, hasOptedIn: true, androidPermissionRequestStarted };
}
function nodeSeekUnreadResponse({ atMe = 0, reply = 0, message = 0 } = {}) {
  return Response.json({ atMe, reply, message });
}

function linuxDoUnreadResponse() {
  return Response.json({ current_user: { username: 'bob', grouped_unread_notifications: { 2: 2 } } });
}

function mockTwoSiteUnreadFetcher() {
  return jest.fn(async (input: string | URL | Request) =>
    String(input).includes('nodeseek') ? nodeSeekUnreadResponse({ reply: 1 }) : linuxDoUnreadResponse()
  );
}

function mockGrantedNodeSeekDelivery() {
  probePermission.mockResolvedValue(true);
  jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(optedInNodeSeekState()));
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

function mockWorkerListPage(listPage: NotificationWorkerDependencies['network']['listPage']) {
  const worker = actualNotificationWorker();
  backgroundWorker.mockImplementation((dependencies) =>
    worker.runNotificationBackgroundWorker({ ...dependencies, network: { ...dependencies.network, listPage } })
  );
}

function sampleReplyNotification(source: NotificationSource, id: string, actorName: string, unread = true) {
  return informationNotification({
    source,
    id,
    actor: { name: actorName },
    title: unread ? 'A reply' : 'read sample',
    unread
  });
}

const sampleNodeSeekDigest = {
  title: 'NodeSeek' as const,
  body: 'Alice 发表了回复'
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

function loggedInSiteSession(site: NotificationSource, id: string, username: string) {
  return createLoggedInSession(site, { currentUser: testForumUser(site, id, username) });
}

function nodeSeekSessions(identityTrust: 'confirmed' | 'unknown' | 'none', userId = '42') {
  const sessions = projectTestAccountSessions(
    createSiteSessionStates({ nodeseek: loggedInSiteSession('nodeseek', userId, 'alice') })
  );
  return {
    ...sessions,
    nodeseek: { ...sessions.nodeseek, hasConfirmedAccount: identityTrust === 'confirmed', identityTrust }
  };
}

function nodeSeekAndLinuxDoSessions() {
  return projectTestAccountSessions(
    createSiteSessionStates({
      nodeseek: loggedInSiteSession('nodeseek', '42', 'alice'),
      linuxdo: loggedInSiteSession('linuxdo', '84', 'bob')
    })
  );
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
  visibleNotificationSources: readonly NotificationSource[] = []
) {
  return {
    appActive: false,
    hasCommittedSourceSettings: true,
    visibleNotificationSources,
    persistedNotificationAccess: { enabled: visibleNotificationSources, disableCounts: {} },
    fetcher: jest.fn(),
    getLinuxDoUserAgent: jest.fn(() => 'linux.do'),
    getNodeSeekUserAgent: jest.fn(() => 'NodeSeek'),
    onSessionExpired: jest.fn(),
    checkRestoredAccount: jest.fn(() => undefined),
    requestAccountRecheck: jest.fn(),
    notify: jest.fn(),
    openSource,
    privateAccessAllowed: (source: NotificationSource, identityKey: string) =>
      defaultPrivateAccessAllowed(sessions, source, identityKey),
    remoteReady: true,
    sessionsReady: true,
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
      persistedNotificationAccess: currentOverrides.persistedNotificationAccess ?? {
        enabled: currentOverrides.visibleNotificationSources ?? defaults.visibleNotificationSources,
        disableCounts: {}
      },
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

function mountTwoSites(overrides: NotificationsRuntimeOverrides = {}) {
  return mountNotificationsRuntime({
    sessions: nodeSeekAndLinuxDoSessions(),
    visibleNotificationSources: ['nodeseek', 'linuxdo'],
    ...overrides
  });
}

function mountNodeSeekRuntime(overrides: Omit<NotificationsRuntimeOverrides, 'sessions'> = {}) {
  return mountNotificationsRuntime({
    sessions: nodeSeekSessions('confirmed'),
    visibleNotificationSources: ['nodeseek'],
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
        ...recordSnapshot.mock.results,
        ...jest.mocked(resetNotificationSourceIdentity).mock.results,
        ...jest.mocked(setGlobalNotificationIntent).mock.results,
        ...jest.mocked(setSourceNotificationIntent).mock.results,
        ...jest.mocked(dismissSourceNotification).mock.results,
        ...backgroundWorker.mock.results,
        ...syncRegistration.mock.results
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
  it.each([true, false])('resumes a same-account 401 only on its original route (replaced %s)', async (replace) => {
    mockNotificationPersistence(twoSiteNotificationState());
    let route = new AbortController();
    const requests: AbortSignal[] = [];
    const checking = Promise.withResolvers<boolean>();
    const requestAccountRecheck = jest.fn(() => checking.promise);
    const runtime = await mountTwoSites({
      getReadRouteSignal: async () => route.signal,
      requestAccountRecheck,
      fetcher: async () => {
        requests.push(route.signal);
        return requests.length === 1
          ? new Response('unauthorized', { status: 401 })
          : Response.json({ notifications: [] });
      }
    });
    const first = route.signal;
    const list = () => runtime.current.gateway.listPage('linuxdo');
    const pending = list();
    try {
      await waitFor(() => expect(requestAccountRecheck).toHaveBeenCalledTimes(1));
      if (replace) {
        route.abort();
        route = new AbortController();
        // Waiting ends with the original route, even while the account check is still persisting.
        await expect(pending).rejects.toMatchObject({ name: 'RequestCanceledError' });
      }
      checking.resolve(true);
      if (!replace) await expect(pending).resolves.toMatchObject({ items: [] });
      await expect(list()).resolves.toMatchObject({ items: [] });
      expect(requests).toEqual(replace ? [first, route.signal] : [first, first, first]);
      expect(requests.at(-1)).toBe(route.signal);
      expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
    } finally {
      checking.resolve(true);
      await pending.catch(() => undefined);
      await runtime.unmount();
    }
  });

  it.each([
    [401, 'expired'],
    [403, 'anonymous'],
    [404, 'same'],
    [403, 'unknown']
  ] as const)('recovers detail HTTP %s through the production Account runtime after %s', async (status, outcome) => {
    useSnapshotClock();
    appQueryClient.clear();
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
    let initialCheck = true;
    let restored = false;
    const fetcher = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(async (url) => {
      if (url.endsWith('/session/current.json')) {
        const verified = initialCheck || restored;
        initialCheck = false;
        return verified ? new Response('{"current_user":{"username":"alice"}}') : accountResponse.promise;
      }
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
        ...systemProxy,
        ...testAccountNavigation,
        initialAuthDeepLinkSettled: true,
        appActive: true,
        visibleContentSources: ['linuxdo'],
        fetcher,
        loginNavigation: { linuxdo: () => true, nodeseek: () => true, yaohuo: () => true, nodeimage: () => true },
        notify,
        nodeSeekRecoveryThreshold: 1,
        openUser: async () => undefined,
        readerDataLoaded: true,
        hasCommittedSourceSettings: true,
        isMoreSectionActive: () => false,
        webViewBlockMessage: ''
      });
      React.useLayoutEffect(() => {
        committedAccount = account;
      }, [account]);
      const notifications = useNotificationsRuntime({
        ...runtimeOptions(undefined, undefined, ['linuxdo']),
        fetcher,
        sessions: account.read.accountSessionViewModels,
        sessionsReady: account.read.sessionsReady,
        sessionEpochs: account.read.forumSessionEpochs,
        checkRestoredAccount: account.read.checkRestoredAccount,
        privateAccessAllowed: account.read.notificationSessionMatches,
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
      await waitFor(() =>
        expect(committedAccount.read.accountSessionViewModels.linuxdo.restoredAccountPending).toBe(true)
      );
      expect(fetcher).not.toHaveBeenCalled();
      await act(async () => {
        expect((await committedAccount.read.checkRestoredAccount('linuxdo'))?.status).toBe('same');
      });
      await waitFor(() => expect(fetcher.mock.calls.filter(([url]) => url.includes('/t/201'))).toHaveLength(1));
      await waitFor(() => expect(probes()).toHaveLength(2));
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
      expect(probes()).toHaveLength(2);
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
    mockNotificationPersistence(stored);
    jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('storage unavailable'));
    const runtime = await mountNodeSeekRuntime({ visibleNotificationSources: allNotificationSources });
    await waitFor(() => expect(runtime.current.initializationError).toContain('存储'));
    await expect(runtime.current.setGlobalEnabled(true)).rejects.toThrow();
    await expect(runtime.current.setSourceEnabled('nodeseek', false)).rejects.toThrow();
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.all([runtime.current.retryInitialization(), runtime.current.retryInitialization()]);
    });
    expect(loadNotificationState).toHaveBeenCalledTimes(2);
    expect(runtime.current).toMatchObject({ ready: true, initializationError: '' });
    expect(runtime.current.state.sources.nodeseek).toEqual(stored.sources.nodeseek);
    expect(await loadNotificationState()).toEqual(stored);
  });

  it.each(['unavailable', 'denied'])(
    'keeps the saved unread count when startup permission is %s',
    async (permission) => {
      mockNotificationPersistence(optedInNodeSeekState({ unreadCount: 80 }));
      if (permission === 'unavailable') probePermission.mockRejectedValueOnce(new Error('permission unavailable'));
      else probePermission.mockResolvedValueOnce(false);
      const runtime = await mountNodeSeekRuntime({ remoteReady: false });
      await waitFor(() =>
        expect(runtime.current).toMatchObject({
          ready: true,
          permission,
          backgroundEnabled: false,
          state: { sources: { nodeseek: { unreadCount: 80 } } }
        })
      );
      expect(Boolean(runtime.current.initializationError)).toBe(permission === 'unavailable');
      expectRegistration(['nodeseek'], { permissionGranted: false, shouldRun: false });
    }
  );

  it('does not write, register or replace new state when held initialization settles after unmount', async () => {
    const pending = Promise.withResolvers<string>();
    mockNotificationPersistence(optedInNodeSeekState({ unreadCount: 3 }));
    jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(pending.promise);
    probePermission.mockResolvedValue(true);
    const runtime = await mountNodeSeekRuntime({ remoteReady: false });
    try {
      await waitFor(() => expect(loadNotificationState).toHaveBeenCalledTimes(1));
      const retry = runtime.current.retryInitialization();
      await runtime.unmount();
      expect(loadNotificationState).toHaveBeenCalledTimes(1);
      const replacement = await mountNodeSeekRuntime({ remoteReady: false });
      await waitFor(() => expect(replacement.current.backgroundEnabled).toBe(true));
      syncRegistration.mockClear();
      await act(async () => {
        pending.resolve(JSON.stringify(nodeSeekNotificationState({ unreadCount: 80 })));
        await retry;
      });
      expect(replacement.current.state.sources.nodeseek.unreadCount).toBe(3);
      expect(replacement.current.backgroundEnabled).toBe(true);
      expectNoCalls({ syncRegistration, persist: AsyncStorage.setItem });
    } finally {
      pending.resolve('{}');
    }
  });

  it('checks Android permission once at startup and revalidates revocation when returning to the App', async () => {
    jest
      .mocked(AsyncStorage.getItem)
      .mockResolvedValue(JSON.stringify(optedInNodeSeekState({ deliveredIds: ['old'] })));
    probePermission.mockResolvedValueOnce(true).mockRejectedValue(new Error('transient permission read error'));
    const runtime = await mountNodeSeekRuntime({
      visibleNotificationSources: allNotificationSources,
      appActive: true,
      remoteReady: false
    });
    await settleStartedRuntimeTasks(false);
    expect(runtime.current).toMatchObject({ permission: 'granted', backgroundEnabled: true });
    expect(probePermission).toHaveBeenCalledTimes(1);

    syncRegistration.mockClear();
    probePermission.mockResolvedValueOnce(false);
    await runtime.backgroundAndResume();
    await waitFor(() => expect(runtime.current.permission).toBe('denied'));
    expect(runtime.current).toMatchObject({ backgroundEnabled: false, initializationError: '' });
    expect(probePermission).toHaveBeenCalledTimes(2);
    await settleStartedRuntimeTasks(false);
    expectRegistration(['nodeseek'], { permissionGranted: false, shouldRun: false });
    expect(syncRegistration.mock.calls.some(([request]) => request.shouldRun)).toBe(false);

    await runtime.backgroundAndResume();
    await waitFor(() => expect(runtime.current.permission).toBe('unavailable'));
    expect(runtime.current.activeSources).toContain('nodeseek');
    expect(probePermission).toHaveBeenCalledTimes(3);

    probePermission.mockResolvedValueOnce(true);
    await act(() => runtime.current.retryInitialization());
    expect(runtime.current).toMatchObject({ permission: 'granted', initializationError: '', backgroundEnabled: true });
    expect(probePermission).toHaveBeenCalledTimes(4);
  });

  it('retries failed registration once on resume and keeps a successful registration', async () => {
    mockGrantedNodeSeekDelivery();
    const pending = Promise.withResolvers<boolean>();
    syncRegistration.mockRejectedValueOnce(new Error('registration unavailable')).mockReturnValueOnce(pending.promise);
    const runtime = await mountNodeSeekRuntime({ appActive: true, remoteReady: false });
    try {
      await waitFor(() => expect(runtime.current.backgroundError).toBeTruthy());
      await runtime.rerender();
      expect(syncRegistration).toHaveBeenCalledTimes(1);
      await runtime.backgroundAndResume();
      await runtime.rerender();
      expect(syncRegistration).toHaveBeenCalledTimes(2);
      await act(async () => pending.resolve(true));
      expect(runtime.current).toMatchObject({ backgroundEnabled: true, backgroundError: '' });
      await runtime.backgroundAndResume();
      expect(syncRegistration).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve(true);
    }
  });

  it('shares held initialization across Strict effect replay', async () => {
    const pending = Promise.withResolvers<string | null>();
    const permission = Promise.withResolvers<boolean>();
    probePermission.mockReturnValueOnce(permission.promise);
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

  it('waits for the account surface barrier to close before exposing notification reads', async () => {
    mockNotificationPersistence(null);
    let barrierOpen = true;
    const sessions = nodeSeekAndLinuxDoSessions();
    const runtime = await mountNotificationsRuntime({
      sessions,
      visibleNotificationSources: ['nodeseek', 'linuxdo'],
      privateAccessAllowed: (source, identityKey) =>
        !(source === 'linuxdo' && barrierOpen) && defaultPrivateAccessAllowed(sessions, source, identityKey)
    });
    await waitForState(() => expect(runtime.current.ready).toBe(true));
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
    probePermission.mockResolvedValue(true);
    const sessions = nodeSeekAndLinuxDoSessions();
    let barrierOpen = false;
    const runtime = await mountNotificationsRuntime({
      sessions,
      visibleNotificationSources: ['linuxdo'],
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
    expectRegistration([], { permissionGranted: true, shouldRun: false });

    barrierOpen = false;
    await act(async () => {
      runtime.current.clearReadBlock('linuxdo', 0);
      await runtime.hook.rerender(undefined);
    });
    await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
    expectRegistration(['linuxdo'], { permissionGranted: true, shouldRun: true });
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
        visibleNotificationSources: ['nodeseek', 'linuxdo']
      });
      await waitForState(() => expect(runtime.current.ready).toBe(true));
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

  it('reuses an exact zero only before 15 seconds and forces reads for refreshes and fresh taps', async () => {
    useSnapshotClock();
    mockNotificationPersistence(nodeSeekNotificationState());
    const fetcher = mockNodeSeekUnreadFetcher({});
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher });
    const listener = await awaitResponseListener();
    const counts: number[] = [];
    for (const wait of [0, 5_000, 9_900, 100]) {
      await actAndWait(() => jest.advanceTimersByTimeAsync(wait));
      await act(async () => runtime.current.setCenterVisible(true));
      counts.push(fetcher.mock.calls.length);
      await act(async () => runtime.current.setCenterVisible(false));
    }
    expect(counts).toEqual([1, 1, 1, 2]);
    await actAndWait(() => runtime.current.refreshSnapshots());
    expect(fetcher).toHaveBeenCalledTimes(3);
    const response = notificationResponse('nodeseek', 'fresh', 2);
    await act(async () => {
      listener(response);
      listener(response);
      runtime.current.setCenterVisible(true);
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
    await act(async () => listener(notificationResponse('nodeseek', 'newer', 3)));
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it.each(['center', 'other', 'background'] as const)(
    'counts foreground unread polls across five minutes (%s)',
    async (page) => {
      useSnapshotClock();
      mockNotificationPersistence(nodeSeekNotificationState());
      const fetcher = mockNodeSeekUnreadFetcher({});
      const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher });
      if (page !== 'other') await act(async () => runtime.current.setCenterVisible(true));
      if (page === 'background') await runtime.update({ appActive: false });
      const initial = fetcher.mock.calls.length;
      const checkpoints: number[] = [];
      for (const delay of [59_999, 1, 239_999, 1]) {
        await actAndWait(() => jest.advanceTimersByTimeAsync(delay));
        checkpoints.push(fetcher.mock.calls.length - initial);
      }
      expect(checkpoints).toEqual(page === 'center' ? [0, 1, 4, 5] : page === 'other' ? [0, 0, 0, 1] : [0, 0, 0, 0]);
    }
  );

  it('joins concurrent manual unread refreshes without reusing a prior zero', async () => {
    useSnapshotClock();
    mockNotificationPersistence(nodeSeekNotificationState());
    const fetcher = mockNodeSeekUnreadFetcher({});
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher });
    await actAndWait(() => jest.advanceTimersByTimeAsync(0));
    const pending = Promise.withResolvers<Response>();
    fetcher.mockImplementation(() => pending.promise);
    const { pending: first } = await actStart(() => runtime.current.refreshSnapshots());
    const { pending: second } = await actStart(() => runtime.current.refreshSnapshots());
    await act(async () => {
      pending.resolve(nodeSeekUnreadResponse({ reply: 1 }));
      await Promise.all([first, second]);
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(runtime.current.hasUnreadNotifications).toBe(true);
  });

  it('joins an in-flight read and never reuses a zero during a pending or unconfirmed mark', async () => {
    useSnapshotClock();
    mockNotificationPersistence(nodeSeekNotificationState());
    const pending = Promise.withResolvers<Response>();
    const fetcher = mockNodeSeekUnreadFetcher({}).mockImplementationOnce(() => pending.promise);
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher });
    const enter = async () => {
      await act(async () => runtime.current.setCenterVisible(true));
      await act(async () => runtime.current.setCenterVisible(false));
    };
    await enter();
    await enter();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(nodeSeekUnreadResponse()));
    const owner = {
      source: 'nodeseek',
      identityKey: 'nodeseek:42',
      sessionEpoch: initialForumSessionEpochs.nodeseek
    } as const;
    const receipt = createNotificationReadReceipt(forumWrites(appQueryClient, owner), 'conversation:7');
    try {
      const attempt = receipt.begin()!;
      await enter();
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(receipt.phase).toBe('pending');
      receipt.failed(attempt);
      await enter();
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(receipt.phase).toBe('retryable');
    } finally {
      endForumWrites(appQueryClient, 'nodeseek');
    }
  });

  it('pauses polling on each challenge, including the same response after verifying the account again', async () => {
    useSnapshotClock();
    const state = twoSiteNotificationState();
    state.globalEnabled = state.sources.linuxdo.intentEnabled = true;
    mockNotificationPersistence(state);
    probePermission.mockResolvedValue(true);
    let challenged = true;
    const fetcher = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('linux.do'))
        return challenged
          ? new Response('<title>Just a moment...</title>', { status: 403, headers: { 'content-type': 'text/html' } })
          : linuxDoUnreadResponse();
      return nodeSeekUnreadResponse();
    });
    const runtime = await mountTwoSites({ appActive: true, fetcher });
    await waitFor(() => expect(runtime.current.getReadBlock('linuxdo')?.kind).toBe('verification-required'));
    await act(async () => runtime.current.setCenterVisible(true));
    const linuxCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes('linux.do')).length;
    const nodeSeekCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes('nodeseek.com')).length;
    const beforeLinux = linuxCalls();
    const beforeNodeSeek = nodeSeekCalls();
    await actAndWait(() => jest.advanceTimersByTimeAsync(120_001));
    expect(linuxCalls()).toBe(beforeLinux);
    expect(nodeSeekCalls()).toBeGreaterThan(beforeNodeSeek);
    const sessions = nodeSeekAndLinuxDoSessions();
    await runtime.update({
      sessions: { ...sessions, linuxdo: { ...sessions.linuxdo, lastVerifiedAt: '2026-09-07T00:00:00.000Z' } }
    });
    await actAndWait(() => jest.advanceTimersByTimeAsync(300_001));
    expect(linuxCalls()).toBe(beforeLinux + 1);
    expect(runtime.current.getReadBlock('linuxdo')?.kind).toBe('verification-required');
    expect(runtime.current.backgroundEnabled).toBe(false);
    challenged = false;
    await act(async () => {
      runtime.current.clearReadBlock('linuxdo', initialForumSessionEpochs.linuxdo);
      await runtime.current.refreshSnapshots();
    });
    expect(linuxCalls()).toBe(beforeLinux + 2);
    expect(runtime.current.getReadBlock('linuxdo')).toBeUndefined();
    await waitFor(() => expect(runtime.current.state.sources.linuxdo.unreadCount).toBe(2));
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
    probePermission.mockResolvedValue(false);
    permissionRequest.mockResolvedValue(false);
    // An early assertion can leave a one-shot dismissal queued after clearAllMocks.
    jest.mocked(dismissSourceNotification).mockReset().mockResolvedValue(undefined);
    jest.mocked(presentSourceNotification).mockImplementation(async (_source, _digest, identifier) => identifier);
    backgroundWorker.mockResolvedValue({
      status: 'success',
      delivered: 0,
      failedSources: 0
    });
    syncRegistration.mockResolvedValue(false);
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
    const runtime = await mountNodeSeekRuntime({ appActive: true, hasCommittedSourceSettings: false, fetcher });

    expect(runtime.current.ready).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    expect(backgroundWorker).not.toHaveBeenCalled();
    expect(syncRegistration).not.toHaveBeenCalled();
    expect(Notifications.addNotificationResponseReceivedListener).not.toHaveBeenCalled();
    await runtime.update({ hasCommittedSourceSettings: true });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(Notifications.addNotificationResponseReceivedListener).toHaveBeenCalled();
  });

  function renderReaderNotifications(fetcher?: Fetcher) {
    const notify = jest.fn();
    const options = runtimeOptions(undefined, nodeSeekSessions('confirmed'));
    return renderHook(
      () => {
        const reader = useReaderRuntime({ notify });
        const notifications = useNotificationsRuntime({
          ...options,
          hasCommittedSourceSettings: reader.contentSources.hasCommittedSourceSettings,
          visibleNotificationSources: reader.contentSources.visibleNotificationSources,
          persistedNotificationAccess: reader.contentSources.persistedNotificationAccess,
          fetcher: fetcher ?? options.fetcher
        });
        return { reader, notifications };
      },
      { wrapper: QueryTestWrapper }
    );
  }

  it('preserves notification intent and delivery state through Reader recovery and failed import', async () => {
    mockLoadReader.mockRejectedValueOnce(new Error('disk unavailable'));
    mockImportReader.mockRejectedValueOnce(new Error('bad backup'));
    const stored = deliveredNodeSeekState({ deliveredIds: ['previous-delivery'] }, { globalEnabled: true });
    const readPersisted = mockNotificationPersistence(stored);
    const fetcher = mockNodeSeekUnreadFetcher({});
    const hook = await renderReaderNotifications(fetcher);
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
    await settleStartedRuntimeTasks(false);
    for (const state of [hook.result.current.notifications.state, readPersisted()]) {
      expect(state.globalEnabled).toBe(true);
      expect(state.sources.nodeseek).toEqual(stored.sources.nodeseek);
    }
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
      probePermission.mockResolvedValue(true);
      const hook = await renderReaderNotifications();
      await waitFor(() => expect(hook.result.current.notifications.activeSources).toContain('nodeseek'));
      await waitFor(() => expect(hook.result.current.notifications.backgroundEnabled).toBe(true));
      syncRegistration.mockClear();
      const command = {
        type: 'settings',
        patch: { kind: 'set-source-enabled', source: 'nodeseek', enabled: false }
      } as const;
      await act(async () => hook.result.current.reader.commitReaderData(command));
      await settleStartedRuntimeTasks(false);
      expect(hook.result.current.notifications.activeSources).not.toContain('nodeseek');
      expect(hook.result.current.notifications.backgroundEnabled).toBe(true);
      expect(syncRegistration).not.toHaveBeenCalled();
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
        else
          write.resolve({
            membership: [],
            counts: {},
            settings: applyReaderSettings(initial.settings, command.patch),
            changed: []
          });
        if (outcome === 'batched re-enable')
          reenable.resolve({ membership: [], counts: {}, settings: initial.settings, changed: [] });
      });
      await settleStartedRuntimeTasks(false);
      if (outcome === 'rollback') {
        expect(hook.result.current.notifications.activeSources).toContain('nodeseek');
        expect(syncRegistration).not.toHaveBeenCalled();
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

  it('starts background registration only after an enable commits, and keeps it until a disable commits', async () => {
    probePermission.mockResolvedValue(true);
    mockNotificationPersistence(optedInNodeSeekState());
    const runtime = await mountNodeSeekRuntime({
      visibleNotificationSources: [],
      persistedNotificationAccess: { enabled: [], disableCounts: {} }
    });
    await waitForState(() => expect(runtime.current.ready).toBe(true));
    await settleStartedRuntimeTasks(false);
    await runtime.update({ visibleNotificationSources: ['nodeseek'] });
    expect(runtime.current).toMatchObject({ activeSources: [], backgroundEnabled: false });
    await runtime.update({ persistedNotificationAccess: { enabled: ['nodeseek'], disableCounts: {} } });
    await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
    expect(runtime.current.activeSources).toEqual(['nodeseek']);
    syncRegistration.mockClear();
    await runtime.update({
      visibleNotificationSources: [],
      privateAccessAllowed: (_source, _identity, access) => access === 'background-registration'
    });
    expect(runtime.current).toMatchObject({ activeSources: [], backgroundEnabled: true });
    expect(syncRegistration).not.toHaveBeenCalled();
    await runtime.update({ persistedNotificationAccess: { enabled: [], disableCounts: { nodeseek: 1 } } });
    expect(runtime.current.backgroundEnabled).toBe(false);
    expect(syncRegistration).toHaveBeenLastCalledWith(
      expect.objectContaining({ shouldRun: false, eligibleSources: [] })
    );
  });

  it('cancels the previous aggregate notification owner without aborting the new enabled-set owner', async () => {
    mockNotificationPersistence(nodeSeekNotificationState());
    const runtime = await mountNodeSeekRuntime();
    await waitForState(() => expect(runtime.current.ready).toBe(true));
    await waitFor(() => expect(syncRegistration).toHaveBeenCalled());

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
      await runtime.update({ visibleNotificationSources: [] });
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
    useSnapshotClock();
    mockNotificationPersistence(twoSiteNotificationState());
    const fetcher = mockTwoSiteUnreadFetcher();
    const runtime = await mountTwoSites({ appActive: true, fetcher });
    await waitFor(() =>
      expect(runtime.current.state.sources).toMatchObject({
        nodeseek: { unreadCount: 1 },
        linuxdo: { unreadCount: 2 }
      })
    );
    expect(runtime.current.hasUnreadNotifications).toBe(true);
    await waitFor(() => expect(runtime.current.activeSources).toEqual(['nodeseek', 'linuxdo']));
    await waitFor(() => expect(syncRegistration).toHaveBeenCalled());
    await settleStartedRuntimeTasks(false);
    const dismissCount = jest.mocked(dismissSourceNotification).mock.calls.length;
    const workerCount = backgroundWorker.mock.calls.length;
    const registrationCount = syncRegistration.mock.calls.length;
    const probes = probePermission.mock.calls.length;
    expect(probes).toBeGreaterThan(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const cancelQueries = jest.spyOn(appQueryClient, 'cancelQueries');
    const removeQueries = jest.spyOn(appQueryClient, 'removeQueries');
    try {
      await runtime.update({ visibleNotificationSources: ['linuxdo', 'nodeseek'] });
      await settleStartedRuntimeTasks(false);

      expect(runtime.current).toMatchObject({
        visibleNotificationSources: ['linuxdo', 'nodeseek'],
        activeSources: ['linuxdo', 'nodeseek']
      });
      expectNoCalls({ cancelQueries, removeQueries });
      expect(dismissSourceNotification).toHaveBeenCalledTimes(dismissCount);
      expect(backgroundWorker).toHaveBeenCalledTimes(workerCount);
      expect(syncRegistration).toHaveBeenCalledTimes(registrationCount);
      expect(probePermission).toHaveBeenCalledTimes(probes);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      cancelQueries.mockRestore();
      removeQueries.mockRestore();
    }
  });

  it('reloads background results on resume even when foreground reads cannot run', async () => {
    const initial = optedInNodeSeekState();
    mockNotificationPersistence(initial);
    const runtime = await mountNodeSeekRuntime({ appActive: true, remoteReady: false });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    await runtime.update({ appActive: false });
    const check = { at: '2026-12-31T06:15:00.000Z', outcome: 'success' } as const;
    initial.sources.nodeseek.backgroundCheck = check;
    mockNotificationPersistence(initial);
    await runtime.update({ appActive: true });
    await waitFor(() => expect(runtime.current.state.sources.nodeseek.backgroundCheck).toEqual(check));
  });

  it('runs one source read and one persistence per ready, resume, and explicit refresh event', async () => {
    useSnapshotClock();
    jest
      .mocked(AsyncStorage.getItem)
      .mockResolvedValue(
        JSON.stringify(nodeSeekNotificationState({ intentEnabled: true }, { globalEnabled: true, hasOptedIn: true }))
      );
    probePermission.mockResolvedValue(true);
    const fetcher = mockNodeSeekUnreadFetcher();
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher, remoteReady: false });

    await waitFor(() => expect(runtime.current.activeSources).toEqual(['nodeseek']));
    expect(fetcher).not.toHaveBeenCalled();

    await runtime.update({ remoteReady: true });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(backgroundWorker).toHaveBeenCalledTimes(1));
    await runtime.update({ sessions: nodeSeekSessions('confirmed') });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(recordSnapshot).toHaveBeenCalledTimes(1);
    expect(backgroundWorker).toHaveBeenCalledTimes(1);

    await runtime.backgroundAndResume();
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(backgroundWorker).toHaveBeenCalledTimes(2));

    await act(async () => runtime.current.refreshSnapshots());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(backgroundWorker).toHaveBeenCalledTimes(3));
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
    probePermission.mockResolvedValue(true);
    const fresh = Promise.withResolvers<Response>();
    const unread = (atMe: number) => nodeSeekUnreadResponse({ atMe });
    const fetcher = jest.fn<Promise<Response>, []>().mockResolvedValueOnce(unread(2)).mockReturnValue(fresh.promise);
    const mount = () => mountNodeSeekRuntime({ appActive: true, fetcher });
    const original = await mount();
    try {
      await waitFor(() => expect(backgroundWorker).toHaveBeenCalledTimes(1));
      await original.unmount();
      const replacement = await mount();
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await settleStartedRuntimeTasks(false);
      const writesWhileFetching = recordSnapshot.mock.calls.length;
      const scansWhileFetching = backgroundWorker.mock.calls.length;
      await act(async () => fresh.resolve(unread(7)));
      await waitFor(() => expect(replacement.current.hasUnreadNotifications).toBe(true));
      await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(2));
      expect(replacement.current.state.sources.nodeseek.unreadCount).toBe(2);
      expect(readPersisted().sources.nodeseek.unreadCount).toBe(2);
      expect(backgroundWorker).toHaveBeenCalledTimes(1);
      await act(async () => freshWrite.resolve());
      await settleStartedRuntimeTasks(false);
      expect(replacement.current.state.sources.nodeseek.unreadCount).toBe(7);
      expect({
        writesWhileFetching,
        scansWhileFetching,
        storedUnread: (await loadNotificationState()).sources.nodeseek.unreadCount,
        persistedCounts: recordSnapshot.mock.calls.map((call) => call[2]),
        scans: backgroundWorker.mock.calls.length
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
      expect({ badge: runtime.current.hasUnreadNotifications, stored: persistedUnread() }).toEqual({
        badge: false,
        stored: undefined
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await act(async () => newResponse.resolve(response(2)));
      await waitFor(() => expect(persistedUnread()).toBe(2));
      expect(runtime.current.hasUnreadNotifications).toBe(true);
      expect(recordSnapshot).toHaveBeenCalledTimes(1);

      const nextResponse = Promise.withResolvers<Response>();
      fetcher.mockImplementationOnce(() => nextResponse.promise);
      sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
      await runtime.update({ sessionEpochs });
      try {
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
        expect(runtime.current.hasUnreadNotifications).toBe(true);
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
      await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(1));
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
                  : { visibleNotificationSources: [] };
          await runtime.update(patch);
          await settleStartedRuntimeTasks(false);
          if (change === 'source-reenabled' || change === 'resume') {
            await runtime.update(
              change === 'source-reenabled' ? { visibleNotificationSources: ['nodeseek'] } : { appActive: true }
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

  it('waits for identity reset before reading and persisting its first snapshot', async () => {
    useSnapshotClock();
    const readPersisted = mockNotificationPersistence(nodeSeekNotificationState());
    let fetchCount = 0;
    const fetcher = jest.fn(async () => nodeSeekUnreadResponse({ reply: ++fetchCount === 1 ? 1 : 5 }));
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher });

    await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(1));
    const dismissal = mockBlockedDismissal();
    try {
      await runtime.update({ sessions: nodeSeekSessions('confirmed', '84') });
      await actAndWait(() => dismissal.started);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => dismissal.release());
    }
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(readPersisted().sources.nodeseek).toEqual(
        expect.objectContaining({ identityKey: 'nodeseek:84', unreadCount: 5 })
      )
    );
  });

  it('keeps a rapidly re-enabled source operationally paused until its disable cleanup finishes', async () => {
    useSnapshotClock();
    probePermission.mockResolvedValue(true);
    mockNotificationPersistence(optedInNodeSeekState({ unreadCount: 4, notificationIdentifier: 'node-digest' }));
    const fetcher = mockNodeSeekUnreadFetcher();
    const runtime = await mountNodeSeekRuntime({
      appActive: true,
      persistedNotificationAccess: { enabled: ['nodeseek'], disableCounts: {} },
      fetcher
    });

    await waitFor(() => expect(backgroundWorker).toHaveBeenCalled());
    const firstWorker = backgroundWorker.mock.calls[0]![0];
    fetcher.mockClear();
    backgroundWorker.mockClear();
    syncRegistration.mockClear();

    const dismissal = mockBlockedDismissal();
    try {
      await runtime.update({ visibleNotificationSources: [] });
      expect(runtime.current.activeSources).not.toContain('nodeseek');
      await expect(firstWorker.sourceAllowed('nodeseek')).resolves.toBe(true);
      await expect(firstWorker.candidateCurrent!('nodeseek', 'nodeseek:42')).resolves.toBe(false);
      expect(dismissSourceNotification).not.toHaveBeenCalledWith('nodeseek', 'node-digest', 'nodeseek:42');
      await runtime.update({ persistedNotificationAccess: { enabled: [], disableCounts: {} } });
      expect(runtime.current.hasUnreadNotifications).toBe(false);
      await waitFor(() =>
        expect(dismissSourceNotification).toHaveBeenCalledWith('nodeseek', 'node-digest', 'nodeseek:42')
      );
      await expect(firstWorker.sourceAllowed('nodeseek')).resolves.toBe(false);
      expect(runtime.current.activeSources).not.toContain('nodeseek');

      await runtime.update({
        visibleNotificationSources: ['nodeseek'],
        persistedNotificationAccess: { enabled: ['nodeseek'], disableCounts: {} }
      });

      expect(runtime.current.activeSources).not.toContain('nodeseek');
      expectNoCalls({ fetcher, runNotificationBackgroundWorker });
    } finally {
      await act(async () => dismissal.release());
    }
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
        visibleNotificationSources: allNotificationSources,
        persistedNotificationAccess: { enabled: allNotificationSources, disableCounts: {} }
      });
      try {
        await waitFor(() => expect(old.current.ready).toBe(true));
        await old.update({
          visibleNotificationSources: ['linuxdo', 'yaohuo'],
          persistedNotificationAccess: { enabled: ['linuxdo', 'yaohuo'], disableCounts: {} }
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
          visibleNotificationSources: allNotificationSources,
          hasCommittedSourceSettings: settingsReady,
          persistedNotificationAccess: { enabled: allNotificationSources, disableCounts: {} },
          appActive: true,
          fetcher
        });
        await waitFor(() => expect(replacement.current.state.sources.nodeseek.identityKey).toBe(identity));
        expect(replacement.current).toMatchObject({ ready: settingsReady, hasUnreadNotifications: false });
        expect(replacement.current.activeSources).not.toContain('nodeseek');
        expect(fetcher).not.toHaveBeenCalled();

        await act(async () => dismissal.resolve());
        await settleStartedRuntimeTasks(false);
        if (!settingsReady) await replacement.update({ hasCommittedSourceSettings: true });
        await waitFor(() => expect(replacement.current.hasUnreadNotifications).toBe(true));
        await waitFor(() => expect(replacement.current.state.sources.nodeseek.deliveryGeneration).toBe(1));
        await actAndWait(() => recordSnapshot.mock.results.at(-1)?.value);
        expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
          identityKey: identity,
          deliveryGeneration: 1,
          unreadCount: 7,
          deliveredIds: userId === '84' ? ['reply:new-account'] : []
        });
        expect(
          jest.mocked(clearNotificationSourceForContentDisable).mock.calls.filter(([site]) => site === 'nodeseek')
        ).toHaveLength(1);
      } finally {
        await act(async () => dismissal.resolve());
      }
    }
  );

  it('retries a failed post-cleanup read without disabling the other inbox', async () => {
    mockNotificationPersistence(twoSiteNotificationState());
    const runtime = await mountTwoSites();
    await waitFor(() => expect(runtime.current.activeSources).toHaveLength(2));
    jest.mocked(loadNotificationState).mockRejectedValueOnce(new Error('storage unavailable'));
    await runtime.update({ visibleNotificationSources: ['linuxdo'] });
    await settleStartedRuntimeTasks(false);
    expect(runtime.current.activeSources).toEqual(['linuxdo']);
    expect(runtime.current.initializationError).toContain('存储');
    await actAndWait(() => runtime.current.retryInitialization());
    await runtime.update({ visibleNotificationSources: ['nodeseek', 'linuxdo'] });
    expect(runtime.current.initializationError).toBe('');
    expect(runtime.current.activeSources).toEqual(['nodeseek', 'linuxdo']);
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
    await runtime.update({ visibleNotificationSources: [] });
    await settleStartedRuntimeTasks(false);

    expect(dismiss).toHaveBeenCalledWith('nodeseek', 'old-android-id', 'nodeseek:42');
    expect(runtime.current.activeSources).not.toContain('nodeseek');
    expect(runtime.current.state.sources.nodeseek.notificationIdentifier).toBe('old-android-id');

    await runtime.update({ visibleNotificationSources: ['nodeseek'] });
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

  it('shows saved unread only for its confirmed owner without a native foreground toast', async () => {
    mockNotificationPersistence(nodeSeekNotificationState({ unreadCount: 1 }));
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);

    try {
      const runtime = await mountNodeSeekRuntime();
      await waitFor(() => expect(runtime.current.hasUnreadNotifications).toBe(true));
      await runtime.update({ sessions: nodeSeekSessions('unknown') });
      expect(runtime.current.hasUnreadNotifications).toBe(false);
      expect(runtime.current.state.sources.nodeseek.unreadCount).toBe(1);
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
    const listPage = jest.fn(async () =>
      completeNotificationPage(
        Array.from({ length: 20 }, (_, index) => sampleReplyNotification('nodeseek', `read-${index}`, 'fixture', false))
      )
    );
    const result = await actualNotificationWorker().runNotificationBackgroundWorker({
      candidateCurrent: () => true,
      sources: ['nodeseek'],
      sourceAllowed: () => true,
      network: {
        restoreProxy: async () => undefined,
        probeAccess: async () => ({ fetcher: unexpectedFetch, identityKey: 'nodeseek:42', userId: '42' }),
        listPage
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
    expect(listPage).toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'success', failedSources: 0, delivered: 0 });
    expect(recordNotificationDelivery).toHaveBeenCalledTimes(1);
    expect(readPersisted().sources.nodeseek).toMatchObject({ unreadCount: 1, lastSuccessAt: expect.any(String) });
    for (let mount = 0; mount < 2; mount += 1) {
      appQueryClient.clear();
      const runtime = await mountNotificationsRuntime({
        sessions: nodeSeekAndLinuxDoSessions(),
        visibleNotificationSources: ['nodeseek'],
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
      expect(runtime.current.hasUnreadNotifications).toBe(true);
      await runtime.unmount();
      await settleStartedRuntimeTasks();
    }
    expect(readPersisted().sources.nodeseek.unreadCount).toBe(1);
  });

  it.each(['unmount', 'replacement', 'not-ready', 'during cleanup'] as const)(
    'leaves the native response for the next listener (%s)',
    async (change) => {
      const open = jest.fn(() => true);
      const options = runtimeOptions(open, undefined, ['nodeseek']);
      const response = notificationResponse('nodeseek', 'next', 2);
      const hook = await renderHook(
        (ready: boolean) => {
          const runtime = useNotificationsRuntime({ ...options, hasCommittedSourceSettings: ready });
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

  it.each([true, false])(
    'keeps the latest cold tap when queued events and a new tap interleave (early echo: %s)',
    async (earlyEcho) => {
      const cold = notificationResponse('linuxdo', 'cold-summary', 2);
      const older = notificationResponse('nodeseek', 'other-summary', 1);
      const fresh = notificationResponse('nodeseek', 'other-summary', 3);
      const lastResponse = mockLastResponseSlot(cold);
      const openSource = jest.fn(() => true);
      await mountNotificationsRuntime({ openSource, visibleNotificationSources: ['linuxdo', 'nodeseek'] });
      await waitFor(() => expect(openSource).toHaveBeenCalledWith('linuxdo', expect.any(String)));
      const listener = await awaitResponseListener();
      await act(async () => {
        // Expo stored the cold tap before these older JS events ran, and JS has already cleared that slot.
        listener(older);
        if (earlyEcho) listener(cold);
      });
      expect(openSource.mock.calls).toEqual([['linuxdo', expect.any(String)]]);
      await act(async () => {
        lastResponse.set(fresh);
        listener(fresh);
        listener(cold);
        listener(fresh);
      });
      expect(openSource.mock.calls).toEqual([
        ['linuxdo', expect.any(String)],
        ['nodeseek', expect.any(String)]
      ]);
      await act(async () => {
        const repeat = notificationResponse('linuxdo', 'cold-summary', 1);
        lastResponse.set(repeat);
        listener(repeat);
      });
      expect(openSource.mock.calls).toEqual([
        ['linuxdo', expect.any(String)],
        ['nodeseek', expect.any(String)],
        ['linuxdo', expect.any(String)]
      ]);
      expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(3);
    }
  );

  it('opens distinct posts of the same digest slot at the same millisecond and deduplicates each echo', async () => {
    const slot = 'wz-message-linuxdo-0';
    const firstReceipt = '1a6f339a-2513-4bd8-822a-04f577149174';
    const secondReceipt = 'e154a117-8177-486f-8108-087aaa747227';
    const first = notificationResponse('linuxdo', slot, 1234, firstReceipt);
    const second = notificationResponse('linuxdo', slot, 1234, secondReceipt);
    const lastResponse = mockLastResponseSlot(null);
    const openSource = jest.fn(() => true);
    await mountNotificationsRuntime({ openSource, visibleNotificationSources: ['linuxdo'] });
    const listener = await awaitResponseListener();
    await act(async () => {
      lastResponse.set(first);
      listener(first);
      lastResponse.set(second);
      listener(second);
      listener(first);
      listener(second);
    });
    expect(openSource.mock.calls).toEqual([
      ['linuxdo', firstReceipt],
      ['linuxdo', secondReceipt]
    ]);
  });

  it('retires the pending tap and old aggregate after a disable and re-enable in a single render', async () => {
    mockNotificationPersistence(nodeSeekNotificationState());
    const openSource = jest.fn(() => true).mockReturnValueOnce(false);
    const runtime = await mountNodeSeekRuntime({ openSource });
    const listener = await awaitResponseListener();
    await act(async () => listener(notificationResponse('nodeseek', 'queued-before-disable', 4)));
    expect(openSource).toHaveBeenCalledTimes(1);
    const key = forumQueryKeys.notificationList({
      source: 'all',
      identityKey: runtime.current.identitySignature,
      unreadOnly: false
    });
    appQueryClient.setQueryData(key, 'prior messages');
    await runtime.update({ persistedNotificationAccess: { enabled: ['nodeseek'], disableCounts: { nodeseek: 1 } } });
    await settleStartedRuntimeTasks(false);
    await waitFor(() => expect(runtime.current.activeSources).toContain('nodeseek'));
    expect(appQueryClient.getQueryData(key)).toBeUndefined();
    await act(async () => runtime.current.onNavigationReady());
    expect(openSource).toHaveBeenCalledTimes(1);
    await act(async () => listener(notificationResponse('nodeseek', 'fresh', 5)));
    expect(openSource).toHaveBeenCalledTimes(2);
  });

  it.each(['success', 'deferred', 'error'] as const)(
    'keeps a newer queued response when the previous navigation returns %s reentrantly',
    async (completion) => {
      const openSource = jest.fn(() => true).mockReturnValueOnce(false);
      const runtime = await mountNotificationsRuntime({
        openSource,
        visibleNotificationSources: ['nodeseek', 'linuxdo']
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
      expect(openSource.mock.calls).toEqual([
        ['nodeseek', expect.any(String)],
        ['nodeseek', expect.any(String)],
        ['linuxdo', expect.any(String)],
        ['linuxdo', expect.any(String)]
      ]);
    }
  );

  it('requires a matching arrival after dispatch and ignores stale acknowledgements for the same source', async () => {
    const recorded = captureDiagnosticEvents();
    try {
      const notify = jest.fn();
      const openSource = jest.fn(() => true);
      const runtime = await mountNotificationsRuntime({ openSource, notify, visibleNotificationSources: ['nodeseek'] });
      const listener = await awaitResponseListener();
      const first = 'a'.repeat(36);
      const second = 'b'.repeat(36);
      const deliver = (receipt: string) => listener(notificationResponse('nodeseek', 'same-slot', 7, receipt));
      const finishes = () =>
        recorded.filter((event) => event.operation === 'notification-response' && event.phase === 'finish');
      await act(async () => deliver(first));
      expect(finishes()).toEqual([]);
      await act(async () => deliver(second));
      const { notificationOpen, onNavigationReady } = runtime.current;
      notificationOpen.arrived(first, 'nodeseek');
      notificationOpen.blocked(first);
      notificationOpen.arrived(second, 'linuxdo');
      expect(notificationOpen.isCurrent(second)).toBe(true);
      expect(notify).not.toHaveBeenCalled();
      expect(finishes().map((event) => event.outcome)).toEqual(['canceled']);
      onNavigationReady();
      notificationOpen.arrived(second, 'nodeseek');
      notificationOpen.arrived(second, 'nodeseek');
      expect(notificationOpen.isCurrent(second)).toBe(false);
      expect(openSource.mock.calls).toEqual([
        ['nodeseek', first],
        ['nodeseek', second]
      ]);
      expect(finishes().map((event) => event.outcome)).toEqual(['canceled', 'success']);
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it('reports a blocked tap once and never repeats it on navigation ready or an echo', async () => {
    const recorded = captureDiagnosticEvents();
    try {
      const notify = jest.fn();
      const openSource = jest.fn(() => true);
      const runtime = await mountNotificationsRuntime({ openSource, notify, visibleNotificationSources: ['linuxdo'] });
      const listener = await awaitResponseListener();
      const receipt = 'c'.repeat(36);
      const response = notificationResponse('linuxdo', 'digest', 8, receipt);
      await act(async () => listener(response));
      const { notificationOpen, onNavigationReady } = runtime.current;
      notificationOpen.blocked(receipt);
      notificationOpen.blocked(receipt);
      notificationOpen.arrived(receipt, 'linuxdo');
      onNavigationReady();
      await act(async () => listener(response));
      expect(openSource).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('消息'));
      const finishes = recorded.filter(
        (event) => event.operation === 'notification-response' && event.phase === 'finish'
      );
      expect(finishes.map((event) => event.outcome)).toEqual(['blocked', 'noop']);
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it.each(['granted', 'denied', 'native-error', 'native-error-after-probe-failure', 'storage-error'] as const)(
    'handles first Android notification opt-in for %s while keeping persisted intent and background reconciliation consistent',
    async (outcome) => {
      useSnapshotClock();
      const readPersisted = mockNotificationPersistence(nodeSeekNotificationState());
      if (outcome === 'native-error-after-probe-failure') {
        probePermission.mockRejectedValueOnce(new Error('startup probe failed'));
      }

      const sessions =
        outcome === 'native-error-after-probe-failure'
          ? projectTestAccountSessions(createSiteSessionStates())
          : nodeSeekSessions('confirmed');
      const runtime = await mountNotificationsRuntime({ sessions, visibleNotificationSources: allNotificationSources });
      await waitFor(() => expect(runtime.current.ready).toBe(true));
      await waitFor(() =>
        expect(runtime.current.permission).toBe(
          outcome === 'native-error-after-probe-failure' ? 'unavailable' : 'denied'
        )
      );
      syncRegistration.mockClear();
      permissionRequest.mockClear();

      if (outcome === 'granted') permissionRequest.mockResolvedValueOnce(true);
      else if (outcome === 'denied') permissionRequest.mockResolvedValueOnce(false);
      else if (outcome === 'native-error' || outcome === 'native-error-after-probe-failure') {
        permissionRequest.mockRejectedValueOnce(new Error('native permission bridge failed'));
      } else {
        jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
      }

      if (outcome === 'storage-error') {
        await actAndWait(() => expect(runtime.current.setGlobalEnabled(true)).rejects.toThrow('disk full'));
        expect(permissionRequest).not.toHaveBeenCalled();
        expect(runtime.current.state).toMatchObject({ globalEnabled: false, hasOptedIn: false });
        expect(readPersisted()).toMatchObject({ globalEnabled: false, hasOptedIn: false });
        return;
      }

      const enableOutcome = await act(() => runtime.current.setGlobalEnabled(true));

      expect(permissionRequest).toHaveBeenCalledTimes(1);
      expect(runtime.current.state).toMatchObject(optInState(true));
      expect(readPersisted()).toMatchObject({
        ...optInState(true),
        sources: {
          nodeseek: expect.objectContaining({ intentEnabled: true }),
          linuxdo: expect.objectContaining({ intentEnabled: true }),
          yaohuo: expect.objectContaining({ intentEnabled: true })
        }
      });
      expect(runtime.current.ready).toBe(true);

      if (outcome === 'granted') {
        expect(enableOutcome).toBe('granted');
        expect(runtime.current).toMatchObject({
          permission: 'granted',
          initializationError: '',
          backgroundEnabled: true
        });
        expectRegistration(['nodeseek'], { permissionGranted: true, shouldRun: true });
        return;
      }

      expect(enableOutcome).toBe(outcome === 'denied' ? 'denied' : 'unavailable');
      expect(runtime.current.backgroundEnabled).toBe(false);
      expect(syncRegistration).toHaveBeenCalled();
      for (const [registration] of syncRegistration.mock.calls) {
        expect(registration).toMatchObject({ permissionGranted: false, shouldRun: false });
      }
      expectRegistration(outcome === 'native-error-after-probe-failure' ? [] : ['nodeseek'], {
        permissionGranted: false,
        shouldRun: false
      });

      if (outcome === 'denied') {
        expect(runtime.current).toMatchObject({ permission: 'denied', initializationError: '' });
        return;
      }

      expect(runtime.current).toMatchObject({
        permission: 'unavailable',
        initializationError: '系统通知权限读取失败，请重试；站内消息仍可使用。'
      });

      // Retrying initialization re-reads permission and clears the error on success.
      probePermission.mockResolvedValueOnce(true);
      await actAndWait(() => runtime.current.retryInitialization());
      expect(runtime.current).toMatchObject({
        permission: 'granted',
        initializationError: '',
        backgroundEnabled: outcome !== 'native-error-after-probe-failure'
      });
    }
  );

  it.each([false, true])(
    'preserves the latest permission when startup finishes after opt-in (revoked: %s)',
    async (revoked) => {
      mockNotificationPersistence(nodeSeekNotificationState());
      const early = Promise.withResolvers<boolean>();
      probePermission.mockReturnValueOnce(early.promise);
      permissionRequest.mockResolvedValue(true);
      const runtime = await mountNodeSeekRuntime({ appActive: true, remoteReady: false });
      try {
        await waitFor(() => expect(runtime.current.ready).toBe(true));
        await actAndWait(() => runtime.current.setGlobalEnabled(true));
        expect(runtime.current).toMatchObject({ permission: 'granted', backgroundEnabled: true });
        if (revoked) await runtime.backgroundAndResume();
        await act(async () => early.resolve(revoked));
        expect(permissionRequest).toHaveBeenCalledTimes(1);
        expect(runtime.current).toMatchObject({
          permission: revoked ? 'denied' : 'granted',
          backgroundEnabled: !revoked
        });
      } finally {
        early.resolve(false);
      }
    }
  );

  it('does not replay a grant when the OS later revoked access and the first marker write failed', async () => {
    mockNotificationPersistence(nodeSeekNotificationState());
    jest.mocked(markAndroidNotificationPermissionRequestStarted).mockRejectedValueOnce(new Error('disk full'));
    permissionRequest.mockResolvedValue(true);
    const runtime = await mountNodeSeekRuntime({ appActive: true, remoteReady: false });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    await actAndWait(() => runtime.current.setGlobalEnabled(true));
    expect(runtime.current.backgroundEnabled).toBe(true);
    await runtime.backgroundAndResume();
    expect(runtime.current).toMatchObject({ permission: 'denied', backgroundEnabled: false });
    expect(runtime.current.state.androidPermissionRequestStarted).toBe(true);
    expect(permissionRequest).toHaveBeenCalledTimes(1);
  });

  it('permits a fresh prompt when both the OS call and marker write failed', async () => {
    mockNotificationPersistence(nodeSeekNotificationState());
    jest.mocked(markAndroidNotificationPermissionRequestStarted).mockRejectedValueOnce(new Error('disk full'));
    permissionRequest.mockRejectedValueOnce(new Error('native error')).mockResolvedValueOnce(true);
    const runtime = await mountNodeSeekRuntime();
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    await actAndWait(() => runtime.current.setGlobalEnabled(true));
    expect(runtime.current.state.androidPermissionRequestStarted).toBe(false);
    await actAndWait(() => runtime.current.requestPermission());
    expect(permissionRequest).toHaveBeenCalledTimes(2);
    expect(runtime.current).toMatchObject({ permission: 'granted', backgroundEnabled: true });
  });

  it.each(['after-unmount', 'while-superseded'] as const)(
    'does not let a replaced runtime instance revoke the new runtime background registration when its old permission request rejects (%s)',
    async (replacementMode) => {
      mockNotificationPersistence(nodeSeekNotificationState());

      let taskRegistered = false;
      syncRegistration.mockImplementation(async ({ shouldRun }) => {
        taskRegistered = shouldRun;
        return shouldRun;
      });

      const oldPermissionRequest = Promise.withResolvers<boolean>();
      permissionRequest.mockReturnValueOnce(oldPermissionRequest.promise);

      const sessions = nodeSeekSessions('confirmed');
      const mount = () => mountNotificationsRuntime({ sessions, visibleNotificationSources: allNotificationSources });
      const oldRuntime = await mount();
      try {
        await waitFor(() => expect(oldRuntime.current).toMatchObject({ ready: true, permission: 'denied' }));

        const { pending: oldEnablePromise } = await actStart(() => oldRuntime.current.setGlobalEnabled(true));
        await waitFor(() => expect(permissionRequest).toHaveBeenCalledTimes(1));

        if (replacementMode === 'after-unmount') await oldRuntime.unmount();

        // Fresh root runtime mounts with permission granted and registers the background task.
        probePermission.mockResolvedValue(true);
        const newRuntime = await mount();
        await waitFor(() => expect(newRuntime.current.backgroundEnabled).toBe(true));
        await waitFor(() => expect(taskRegistered).toBe(true));

        // The stale permission request from the old runtime now throws/rejects.
        await actRejectAndWait(
          oldPermissionRequest,
          () => expect(oldEnablePromise).resolves.toBe('invalidated'),
          new Error('native permission bridge failed')
        );

        expect(taskRegistered).toBe(true);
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

  async function mountPermissionRuntime() {
    const runtime = await mountNodeSeekRuntime({ appActive: true });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    return runtime;
  }

  it('leaves the first Android prompt available if the runtime changes during channel creation', async () => {
    const persisted = mockNotificationPersistence(nodeSeekNotificationState());
    const channel = Promise.withResolvers<void>();
    jest.mocked(ensureMessageNotificationChannel).mockReturnValueOnce(channel.promise);
    permissionRequest.mockResolvedValueOnce(true);
    const first = await mountPermissionRuntime();
    try {
      const { pending } = await actStart(() => first.current.setGlobalEnabled(true));
      await waitFor(() => expect(ensureMessageNotificationChannel).toHaveBeenCalled());
      const replacement = await mountPermissionRuntime();
      await act(async () => {
        channel.resolve();
        expect(await pending).toBe('invalidated');
      });
      expect(permissionRequest).not.toHaveBeenCalled();
      expect(persisted()).toMatchObject(optInState(false));
      await actAndWait(() => expect(replacement.current.requestPermission()).resolves.toBe('granted'));
      expect(permissionRequest).toHaveBeenCalledTimes(1);
      expect(persisted()).toMatchObject(optInState(true));
      expectRegistration(['nodeseek'], { permissionGranted: true, shouldRun: true });
    } finally {
      channel.resolve();
    }
  });

  it('applies a pending Android grant to the replacement without another tap', async () => {
    const persisted = mockNotificationPersistence(nodeSeekNotificationState());
    const dialog = Promise.withResolvers<boolean>();
    permissionRequest.mockReturnValueOnce(dialog.promise);
    const first = await mountPermissionRuntime();
    try {
      const { pending } = await actStart(() => first.current.setGlobalEnabled(true));
      await waitFor(() => expect(persisted()).toMatchObject(optInState(true)));
      const replacement = await mountPermissionRuntime();
      expect(replacement.current.permission).toBe('denied');
      await act(async () => {
        dialog.resolve(true);
        expect(await pending).toBe('invalidated');
      });
      await waitFor(() =>
        expect(replacement.current).toMatchObject({ permission: 'granted', backgroundEnabled: true })
      );
      expect(permissionRequest).toHaveBeenCalledTimes(1);
      expectRegistration(['nodeseek'], { permissionGranted: true, shouldRun: true });
    } finally {
      dialog.resolve(false);
    }
  });

  it.each(['pending', 'denied', 'granted'] as const)(
    'keeps a single Android prompt across a remount while saving its marker (dialog %s)',
    async (result) => {
      const marker = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const persisted = mockNotificationPersistence(nodeSeekNotificationState(), (next) => {
        if (next.androidPermissionRequestStarted) {
          started.resolve();
          return marker.promise;
        }
      });
      const dialog = Promise.withResolvers<boolean>();
      permissionRequest.mockReturnValueOnce(dialog.promise);
      const first = await mountPermissionRuntime();
      try {
        const { pending } = await actStart(() => first.current.setGlobalEnabled(true));
        await started.promise;
        if (result !== 'pending') {
          await act(async () => dialog.resolve(result === 'granted'));
          probePermission.mockResolvedValue(result === 'granted');
        }
        const replacement = await mountPermissionRuntime();
        expect(replacement.current.state).toMatchObject(optInState(false));
        expect(replacement.current.backgroundEnabled).toBe(result === 'granted');
        const { pending: follow } = await actStart(() => replacement.current.requestPermission());
        await act(async () => {
          marker.resolve();
          dialog.resolve(true);
          expect(await pending).toBe('invalidated');
          expect(await follow).toBe(result === 'denied' ? 'denied' : 'granted');
        });
        expect(permissionRequest).toHaveBeenCalledTimes(1);
        expect(persisted()).toMatchObject(optInState(true));
        expect(replacement.current.backgroundEnabled).toBe(result !== 'denied');
      } finally {
        marker.resolve();
        dialog.resolve(false);
      }
    }
  );

  it('retries a failed marker write after remount without asking Android again', async () => {
    const persisted = mockNotificationPersistence(nodeSeekNotificationState());
    jest.mocked(markAndroidNotificationPermissionRequestStarted).mockRejectedValueOnce(new Error('disk full'));
    permissionRequest.mockResolvedValueOnce(false);
    const first = await mountPermissionRuntime();
    await actAndWait(() => first.current.setGlobalEnabled(true));
    expect(persisted()).toMatchObject(optInState(false));
    const replacement = await mountPermissionRuntime();
    await actAndWait(() => replacement.current.requestPermission());
    expect(replacement.current.permission).toBe('denied');
    expect(permissionRequest).toHaveBeenCalledTimes(1);
    expect(persisted()).toMatchObject(optInState(true));
  });

  it.each(['disable', 'continue'])('honors %s while notification channel preparation is pending', async (action) => {
    const persisted = mockNotificationPersistence(nodeSeekNotificationState());
    const channel = Promise.withResolvers<void>();
    jest.mocked(ensureMessageNotificationChannel).mockReturnValueOnce(channel.promise);
    permissionRequest.mockResolvedValue(false);
    const runtime = await mountNodeSeekRuntime();
    await waitForState(() => expect(runtime.current.ready).toBe(true));
    const { pending } = await actStart(() => runtime.current.setGlobalEnabled(true));
    await waitFor(() => expect(ensureMessageNotificationChannel).toHaveBeenCalled());
    const follow = action === 'disable' ? runtime.current.setGlobalEnabled(false) : runtime.current.requestPermission();
    await waitFor(() => expect(persisted().globalEnabled).toBe(action === 'continue'));
    await act(async () => {
      channel.resolve();
      await Promise.all([pending, follow]);
    });
    expect(permissionRequest).toHaveBeenCalledTimes(action === 'continue' ? 1 : 0);
    expect(persisted().androidPermissionRequestStarted).toBe(action === 'continue');
  });

  it('keeps androidPermissionRequestStarted false when channel preparation fails before OS permission is issued and allows retry', async () => {
    const readPersisted = mockNotificationPersistence(nodeSeekNotificationState());
    jest
      .mocked(ensureMessageNotificationChannel)
      .mockRejectedValueOnce(new Error('channel creation failed'))
      .mockResolvedValueOnce(undefined);
    permissionRequest.mockResolvedValueOnce(true);

    const runtime = await mountNodeSeekRuntime({ visibleNotificationSources: allNotificationSources });
    await waitForState(() => expect(runtime.current.ready).toBe(true));
    const firstOutcome = await act(() => runtime.current.setGlobalEnabled(true));
    expect(firstOutcome).toBe('unavailable');
    expect(permissionRequest).not.toHaveBeenCalled();
    expect(readPersisted()).toMatchObject(optInState(false));
    expect(runtime.current).toMatchObject({ permission: 'unavailable', backgroundEnabled: false });

    const retryOutcome = await act(() => runtime.current.requestPermission());
    expect(retryOutcome).toBe('granted');
    expect(permissionRequest).toHaveBeenCalledTimes(1);
    expect(readPersisted()).toMatchObject(optInState(true));
    expect(runtime.current).toMatchObject({ permission: 'granted', backgroundEnabled: true });
  });

  it('hands a saved source preference to the replacement inbox before dismissing the disabled digest', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const persisted = mockNotificationPersistence(
      optedInNodeSeekState({ notificationIdentifier: 'old-digest' }),
      async (state) => {
        if (!state.sources.nodeseek.intentEnabled) {
          entered.resolve();
          await release.promise;
        }
      }
    );
    probePermission.mockResolvedValue(true);
    const original = await mountNodeSeekRuntime();
    try {
      await waitFor(() => expect(original.current.backgroundEnabled).toBe(true));
      const { pending } = await actStart(() => original.current.setSourceEnabled('nodeseek', false));
      await entered.promise;
      const replacement = await mountNodeSeekRuntime();
      await actResolveAndWait(release, () => pending);
      await settleStartedRuntimeTasks(false);
      expect(replacement.current).toMatchObject({ ready: true, backgroundEnabled: false });
      expect(replacement.current.state).toEqual(persisted());
      expect(replacement.current.state.sources.nodeseek.intentEnabled).toBe(false);
      expect(replacement.current.state.sources.nodeseek.notificationIdentifier).toBeUndefined();
    } finally {
      release.resolve();
    }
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
      probePermission.mockResolvedValue(true);
      const runtime = await mountNodeSeekRuntime({
        visibleNotificationSources: allNotificationSources,
        appActive: true,
        remoteReady: false
      });
      await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
      const failure = new Error('dismiss failed');
      jest.mocked(dismissSourceNotification).mockImplementationOnce(async () => {
        expectRegistration(scope === 'source' ? [] : ['nodeseek'], { permissionGranted: true, shouldRun: false });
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
      expect(runtime.current.state.globalEnabled).toBe(scope === 'source');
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
    const dismiss = jest.mocked(dismissSourceNotificationExact);
    const originalDismiss = dismiss.getMockImplementation()!;
    dismiss.mockReturnValueOnce(release.promise).mockReturnValueOnce(release.promise);
    try {
      const runtime = await mountNodeSeekRuntime({
        visibleNotificationSources: ['nodeseek', 'linuxdo'],
        remoteReady: false
      });
      await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(2));
      await act(async () => release.resolve());
      await waitFor(async () => {
        const state = await loadNotificationState();
        expect(state.sources.nodeseek.notificationIdentifier).toBeUndefined();
        expect(state.sources.linuxdo.notificationIdentifier).toBeUndefined();
      });
      expect(runtime.current.state.sources.nodeseek.notificationIdentifier).toBeUndefined();
      expect(runtime.current.state.sources.linuxdo.notificationIdentifier).toBeUndefined();
    } finally {
      release.resolve();
      dismiss.mockReset().mockImplementation(originalDismiss);
    }
  });

  it('settles a cold disabled digest without clearing a replacement after the user re-enables delivery', async () => {
    mockNotificationPersistence(
      nodeSeekNotificationState(
        { intentEnabled: false, baselineReady: false, deliveredIds: [], notificationIdentifier: 'old-android-id' },
        { globalEnabled: true, hasOptedIn: true }
      )
    );
    probePermission.mockResolvedValue(true);
    const dismissal = Promise.withResolvers<void>();
    jest.mocked(dismissSourceNotificationExact).mockReturnValueOnce(dismissal.promise);
    const runtime = await mountNodeSeekRuntime({
      visibleNotificationSources: allNotificationSources,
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

  function seedNodeSeekLists(runtime: Pick<NotificationRouteRuntimeValue, 'identityKeys' | 'identitySignature'>) {
    const identityKey = runtime.identityKeys.nodeseek;
    if (!identityKey) throw new Error('Expected a NodeSeek identity');
    const keys = [
      forumQueryKeys.notificationList({ source: 'nodeseek', categoryId: 'all', identityKey, unreadOnly: false }),
      forumQueryKeys.notificationList({ source: 'all', identityKey: runtime.identitySignature, unreadOnly: false })
    ];
    const cached = { pages: [{ items: [sampleReplyNotification('nodeseek', 'cached', 'Alice')] }], pageParams: [{}] };
    for (const key of keys) {
      appQueryClient.setQueryData(key, cached);
      expect(appQueryClient.getQueryData(key)).toBe(cached);
    }
    return { cached, keys };
  }

  it.each([
    { current: '42', androidEnabled: false },
    { current: '84', androidEnabled: true }
  ])(
    'checks account $current once it can be restored, even without Android notifications or a matching subscription',
    async ({ current, androidEnabled }) => {
      const saved = optedInNodeSeekState({ unreadCount: 7, intentEnabled: androidEnabled });
      const readSaved = mockNotificationPersistence(saved);
      probePermission.mockResolvedValue(androidEnabled);
      const sessions = nodeSeekSessions('unknown', current);
      const fetcher = mockNodeSeekUnreadFetcher();
      let localReady = false;
      const started = jest.fn(async () => ({
        status: 'same' as const,
        session: loggedInSiteSession('nodeseek', current, 'alice')
      }));
      const checkRestoredAccount = jest.fn(() => (localReady ? started() : undefined));
      const runtime = await mountNotificationsRuntime({
        sessions: { ...sessions, nodeseek: { ...sessions.nodeseek, restoredAccountPending: true } },
        visibleNotificationSources: ['nodeseek'],
        appActive: true,
        remoteReady: false,
        checkRestoredAccount,
        fetcher,
        privateAccessAllowed: (_site, identity, purpose) =>
          purpose === 'background-registration' && identity === `nodeseek:${current}`
      });
      await waitFor(() => expect(runtime.current.ready).toBe(true));
      expect(checkRestoredAccount).not.toHaveBeenCalled();
      await runtime.update({ remoteReady: true });
      expect(started).not.toHaveBeenCalled();
      localReady = true;
      await runtime.rerender();
      await runtime.rerender();
      expect(started).toHaveBeenCalledTimes(1);
      expect(runtime.current.hasUnreadNotifications).toBe(false);
      expectNoCalls({ fetcher, backgroundWorker, recordSnapshot });
      expect(readSaved().sources.nodeseek).toEqual(saved.sources.nodeseek);
      expect(checkRestoredAccount).toHaveBeenCalledWith('nodeseek');
      await runtime.update({
        sessions: nodeSeekSessions('confirmed', current),
        privateAccessAllowed: undefined
      });
      await waitFor(() => expect(runtime.current.hasUnreadNotifications).toBe(true));
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(started).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['account', 'permission', 'denied', 'disabled'] as const)(
    'keeps an existing registration while restoration is undecided but honors revocations immediately (%s)',
    async (last) => {
      mockNotificationPersistence({ ...optedInNodeSeekState(), androidPermissionRequestStarted: true });
      const permission = Promise.withResolvers<boolean>();
      if (last === 'permission') probePermission.mockReturnValueOnce(permission.promise);
      else probePermission.mockResolvedValue(last !== 'denied');
      const runtime = await mountNotificationsRuntime({
        sessions: nodeSeekSessions('unknown'),
        sessionsReady: last === 'permission',
        remoteReady: false,
        visibleNotificationSources: last === 'disabled' ? [] : ['nodeseek'],
        privateAccessAllowed: (_source, _identity, purpose) =>
          last === 'permission' && purpose === 'background-registration'
      });
      await waitFor(() => expect(runtime.current.ready).toBe(true));
      if (last === 'denied' || last === 'disabled') {
        expectRegistration([], { permissionGranted: last !== 'denied', shouldRun: false });
        return;
      }
      expect(syncRegistration).not.toHaveBeenCalled();
      if (last === 'permission') {
        expect(await act(() => runtime.current.setGlobalEnabled(true))).toBe('checking');
        await act(async () => permission.resolve(true));
      } else
        await runtime.update({
          sessionsReady: true,
          privateAccessAllowed: (_source, _identity, purpose) => purpose === 'background-registration'
        });
      expectRegistration(['nodeseek'], { permissionGranted: true, shouldRun: true });
      expect(syncRegistration.mock.calls.every(([registration]) => registration.shouldRun)).toBe(true);
    }
  );

  it('keeps a restored subscription eligible for a background probe without granting foreground access', async () => {
    const readSaved = mockNotificationPersistence(optedInNodeSeekState());
    probePermission.mockResolvedValue(true);
    const sessions = nodeSeekSessions('unknown');
    const fetcher = mockNodeSeekUnreadFetcher();
    const runtime = await mountNotificationsRuntime({
      sessions,
      visibleNotificationSources: ['nodeseek'],
      appActive: true,
      fetcher,
      privateAccessAllowed: (site, identity, purpose) =>
        purpose === 'background-registration' && site === 'nodeseek' && identity === 'nodeseek:42'
    });
    await waitFor(() => expect(runtime.current.ready).toBe(true));
    await settleStartedRuntimeTasks(false);
    expect(runtime.current).toMatchObject({ activeSources: [], backgroundEnabled: true });
    expectRegistration(['nodeseek'], { permissionGranted: true, shouldRun: true });
    expectNoCalls({ fetcher, backgroundWorker, recordSnapshot });
    expect(readSaved().sources.nodeseek).toEqual(optedInNodeSeekState().sources.nodeseek);
    await runtime.update({ privateAccessAllowed: () => false });
    expectRegistration([], { permissionGranted: true, shouldRun: false });
  });

  it('retains the trusted identity, cache, and delivery watermark while identity is unknown', async () => {
    mockNotificationPersistence(deliveredNodeSeekState());
    const fetcher = mockNodeSeekUnreadFetcher();
    const runtime = await mountNodeSeekRuntime({ fetcher });
    await waitFor(() => expect(runtime.current.activeSources).toContain('nodeseek'));
    const { cached, keys } = seedNodeSeekLists(runtime.current);
    await runtime.update({ sessions: nodeSeekSessions('unknown'), appActive: true });
    await settleStartedRuntimeTasks(false);
    await waitFor(() => expect(runtime.current.identityKeys.nodeseek).toBe('nodeseek:42'));
    expect(runtime.current.activeSources).not.toContain('nodeseek');
    expect(runtime.current.state.sources.nodeseek.deliveredIds).toEqual(['reply:known']);
    for (const key of keys) expect(appQueryClient.getQueryData(key)).toBe(cached);
    expect(jest.mocked(dismissSourceNotification).mock.calls.map(([source]) => source)).not.toContain('nodeseek');
    expect(fetcher).not.toHaveBeenCalled();
    await runtime.update({ sessions: nodeSeekSessions('confirmed') });
    await waitFor(() => expect(runtime.current.hasUnreadNotifications).toBe(true));
    expect(fetcher).toHaveBeenCalled();
  });

  it('shares one linux.do chat directory per foreground badge and delivery round (NOTIFY-03)', async () => {
    useSnapshotClock();
    backgroundWorker.mockImplementation(actualNotificationWorker().runNotificationBackgroundWorker);
    probePermission.mockResolvedValue(true);
    mockNotificationPersistence(
      createNotificationState({
        globalEnabled: true,
        sources: { linuxdo: { intentEnabled: true, identityKey: 'linuxdo:84', baselineReady: true } }
      })
    );
    const paths: string[] = [];
    let unread = false;
    const fetcher: Fetcher = async (input) => {
      const path = new URL(input).pathname;
      paths.push(path);
      if (path === '/session/current.json')
        return Response.json({ current_user: { username: 'bob', grouped_unread_notifications: {} } });
      if (path === '/notifications') return Response.json({ notifications: [] });
      if (path === '/chat/api/me/channels')
        return Response.json({
          direct_message_channels: [{ id: 71, current_user_membership: { last_read_message_id: 10 } }],
          public_channels: [],
          tracking: { channel_tracking: { 71: { unread_count: unread ? 1 : 0 } } }
        });
      if (path === '/chat/api/channels/71/messages')
        return Response.json({
          messages: [{ id: 11, chat_channel_id: 71, user: { username: 'alice' } }],
          meta: { can_load_more_past: false }
        });
      throw new Error(`Unexpected notification read ${path}`);
    };
    const runtime = await mountNotificationsRuntime({
      sessions: nodeSeekAndLinuxDoSessions(),
      visibleNotificationSources: ['linuxdo'],
      appActive: true,
      fetcher
    });
    await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(1));
    const round = ['/session/current.json', '/chat/api/me/channels', '/notifications'];
    expect(paths).toEqual(round);
    expect(presentSourceNotification).not.toHaveBeenCalled();

    unread = true;
    await actAndWait(() => runtime.current.refreshSnapshots());
    await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(2));
    expect(paths).toEqual([...round, ...round, '/chat/api/channels/71/messages']);
    expect(runtime.current.hasUnreadNotifications).toBe(true);
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
    expect((await loadNotificationState()).sources.linuxdo.deliveredIds).toContain('chat-message:11');
  });

  function renderYaohuoDeliveryRuntime(fetcher: Fetcher, initial: NotificationSourceStatePatch = {}) {
    backgroundWorker.mockImplementation(actualNotificationWorker().runNotificationBackgroundWorker);
    probePermission.mockResolvedValue(true);
    mockNotificationPersistence(
      createNotificationState({
        globalEnabled: true,
        sources: { yaohuo: { intentEnabled: true, identityKey: 'yaohuo:7', baselineReady: true, ...initial } }
      })
    );
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({ yaohuo: loggedInSiteSession('yaohuo', '7', 'alice') })
    );
    return mountNotificationsRuntime({ sessions, visibleNotificationSources: ['yaohuo'], appActive: true, fetcher });
  }

  function inboxPage(page: number, total: number, unread: boolean) {
    return new Response(
      `<ul class="msglist-rows"><li><a class="msglist-row${unread ? ' is-unread' : ''}" href="/bbs/messagelist_view.aspx?id=${page}"><span class="msglist-from">甲</span></a></li></ul>
       <div class="showpage">${page}/${total} 页</div>`,
      { status: 200, headers: { 'content-type': 'text/html' } }
    );
  }

  it.each([
    { total: 61, unread: 'all', pages: 61, baselineReady: true, alerts: 1 },
    { total: 81, unread: 65, pages: 80, baselineReady: true, alerts: 1 },
    { total: 81, unread: 1, pages: 80, baselineReady: false, alerts: 0 }
  ])(
    'keeps a capped Yaohuo badge and delivers unread IDs without refetching pages ($unread, baseline $baselineReady)',
    async ({ total, unread, pages, baselineReady, alerts }) => {
      useSnapshotClock();
      const requested: number[] = [];
      const runtime = await renderYaohuoDeliveryRuntime(
        async (input) => {
          const page = Number(new URL(input).searchParams.get('page'));
          requested.push(page);
          return inboxPage(page, total, unread === 'all' || page === unread);
        },
        { baselineReady, unreadCount: 0 }
      );
      const pass = Array.from({ length: pages }, (_, index) => index + 1);
      await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(1));
      expect(runtime.current.hasUnreadNotifications).toBe(true);
      expect(requested).toEqual(pass);
      expect(presentSourceNotification).toHaveBeenCalledTimes(alerts);
      const expected = unread === 'all' ? pass.map(String) : [String(unread)];
      expect((await loadNotificationState()).sources.yaohuo.deliveredIds).toEqual(expected.slice(0, 60));
      await act(async () => runtime.current.setCenterVisible(true));
      await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(2));
      expect(requested).toEqual([...pass, ...pass]);
      expect(recordSnapshot).not.toHaveBeenCalled();
      expect((await loadNotificationState()).sources.yaohuo).toMatchObject({
        unreadCount: 0,
        baselineReady: true,
        deliveredIds: expected
      });
      expect(presentSourceNotification).toHaveBeenCalledTimes(unread === 'all' ? 2 : alerts);
    }
  );

  it('ignores a late Yaohuo page after a change of account', async () => {
    useSnapshotClock();
    const last = Promise.withResolvers<Response>();
    const requested = jest.fn(async (input: string) => {
      const page = Number(new URL(input).searchParams.get('page'));
      return page === 2 ? last.promise : inboxPage(page, 2, true);
    });
    const runtime = await renderYaohuoDeliveryRuntime(requested);
    await waitFor(() => expect(requested).toHaveBeenCalledTimes(2));
    await runtime.update({
      sessions: projectTestAccountSessions(
        createSiteSessionStates({ yaohuo: loggedInSiteSession('yaohuo', '8', 'bob') })
      ),
      fetcher: async () => inboxPage(1, 1, false)
    });
    await act(async () => last.resolve(inboxPage(2, 2, true)));
    await waitFor(() => expect(runtime.current.state.sources.yaohuo.identityKey).toBe('yaohuo:8'));
    await settleStartedRuntimeTasks(false);
    expect(runtime.current.hasUnreadNotifications).toBe(false);
    expect(presentSourceNotification).not.toHaveBeenCalled();
  });

  it('keeps the last complete Yaohuo count and delivery when a refreshed tail is broken', async () => {
    useSnapshotClock();
    let broken = false;
    const fetcher = jest.fn(async (input: string) => {
      const page = Number(new URL(input).searchParams.get('page'));
      if (broken && page === 2) return new Response('<p>无法识别的收件箱</p>');
      return inboxPage(page, 2, broken || page === 2);
    });
    const runtime = await renderYaohuoDeliveryRuntime(fetcher);
    await waitFor(() => expect(recordNotificationDelivery).toHaveBeenCalledTimes(1));
    broken = true;
    await actAndWait(() => runtime.current.refreshSnapshots());
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(recordSnapshot).toHaveBeenCalledTimes(1);
    expect(recordNotificationDelivery).toHaveBeenCalledTimes(1);
    expect(presentSourceNotification).toHaveBeenCalledTimes(1);
    expect((await loadNotificationState()).sources.yaohuo).toMatchObject({ unreadCount: 1, deliveredIds: ['2'] });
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
      await waitFor(() => expect(runtime.current.hasUnreadNotifications).toBe(false));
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
    probePermission.mockResolvedValue(true);
    const write = Promise.withResolvers<void>();
    const saveUnread = jest.fn(() => write.promise);
    const readPersisted = mockNotificationPersistence(optedInNodeSeekState(), (next) => {
      if (next.sources.nodeseek.unreadCount === 1) return saveUnread();
    });
    try {
      const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher: mockNodeSeekUnreadFetcher() });
      await waitFor(() => expect(saveUnread).toHaveBeenCalledTimes(1));
      expect(backgroundWorker).not.toHaveBeenCalled();
      expect(readPersisted().sources.nodeseek.unreadCount).toBeUndefined();
      await actResolveAndWait(write, () => recordSnapshot.mock.results[0].value);
      await waitFor(() => expect(runtime.current.hasUnreadNotifications).toBe(true));
      expect(readPersisted().sources.nodeseek.unreadCount).toBe(1);
      await waitFor(() =>
        expect(backgroundWorker).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }))
      );
    } finally {
      write.resolve();
    }
    const dependencies = backgroundWorker.mock.calls[0]![0];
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

  it.each(['rerun', 'cleanup', 'epoch', 'identity', 'background', 'disable', 'unmount', 'permission'] as const)(
    'coalesces repeated foreground deliveries and respects %s before the next run',
    async (change) => {
      useSnapshotClock();
      probePermission.mockResolvedValue(true);
      mockNotificationPersistence(nodeSeekNotificationState({ intentEnabled: true }, { globalEnabled: true }));
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof runNotificationBackgroundWorker>>>();
      const pendingRerun = Promise.withResolvers<Awaited<ReturnType<typeof runNotificationBackgroundWorker>>>();
      const pendingCleanup = Promise.withResolvers<void>();
      const nextSessionSnapshot = Promise.withResolvers<Response>();
      let waitingForNextSession = false;
      const unread = () => nodeSeekUnreadResponse({ reply: 1 });
      backgroundWorker.mockImplementationOnce((dependencies) => {
        if (change === 'cleanup') {
          dependencies.captureDeliverySettlement?.(pendingCleanup.promise);
          return Promise.resolve({ status: 'failed', reason: 'deadline', delivered: 0, failedSources: 0 });
        }
        return pending.promise;
      });
      if (change === 'rerun') {
        backgroundWorker.mockImplementationOnce(() => pendingRerun.promise);
      }
      const fetcher = jest.fn(async () => (waitingForNextSession ? nextSessionSnapshot.promise : unread()));
      const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher });
      try {
        await waitFor(() => expect(backgroundWorker).toHaveBeenCalledTimes(1));
        for (let index = 0; index < 8; index += 1) {
          await actAndWait(() => runtime.current.refreshSnapshots());
          await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(index + 2));
        }
        expect(backgroundWorker).toHaveBeenCalledTimes(1);
        if (change === 'epoch' || change === 'identity') {
          const reads = fetcher.mock.calls.length;
          waitingForNextSession = true;
          await runtime.update(
            change === 'epoch'
              ? { sessionEpochs: { ...initialForumSessionEpochs, nodeseek: 1 } }
              : { sessions: nodeSeekSessions('confirmed', '84') }
          );
          await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(reads + 1));
        } else if (change === 'background') {
          await runtime.update({ appActive: false });
        } else if (change === 'disable') {
          await actAndWait(() => runtime.current.setSourceEnabled('nodeseek', false));
        } else if (change === 'unmount') {
          await act(async () => runtime.unmount());
        } else if (change === 'permission') {
          probePermission.mockResolvedValue(false);
          await runtime.backgroundAndResume();
          await waitFor(() => expect(runtime.current.permission).toBe('denied'));
        }
        if (change !== 'rerun' && change !== 'cleanup') {
          const running = backgroundWorker.mock.calls[0]![0];
          await expect(running.candidateCurrent?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
        }
        await act(async () => {
          pending.resolve({ status: 'success', delivered: 0, failedSources: 0 });
          if (change === 'cleanup') pendingCleanup.resolve();
        });
        if (change === 'rerun' || change === 'cleanup') {
          await waitFor(() => expect(backgroundWorker).toHaveBeenCalledTimes(2));
        } else {
          await settleStartedRuntimeTasks(false);
          expect(backgroundWorker).toHaveBeenCalledTimes(1);
        }
        if (change === 'epoch' || change === 'identity') {
          await act(async () => nextSessionSnapshot.resolve(unread()));
          await waitFor(() => expect(backgroundWorker).toHaveBeenCalledTimes(2));
          const current = backgroundWorker.mock.calls[1]![0];
          const owner = change === 'identity' ? 'nodeseek:84' : 'nodeseek:42';
          await expect(current.candidateCurrent?.('nodeseek', owner)).resolves.toBe(true);
          if (change === 'identity')
            await expect(current.candidateCurrent?.('nodeseek', 'nodeseek:42')).resolves.toBe(false);
        }
        if (change === 'rerun') {
          for (let index = 0; index < 8; index += 1) {
            await actAndWait(() => runtime.current.refreshSnapshots());
            await waitFor(() => expect(recordSnapshot).toHaveBeenCalledTimes(index + 10));
          }
          expect(backgroundWorker).toHaveBeenCalledTimes(2);
          await act(async () => pendingRerun.resolve({ status: 'success', delivered: 0, failedSources: 0 }));
          await waitFor(() => expect(backgroundWorker).toHaveBeenCalledTimes(3));
        }
      } finally {
        pending.resolve({ status: 'success', delivered: 0, failedSources: 0 });
        pendingRerun.resolve({ status: 'success', delivered: 0, failedSources: 0 });
        pendingCleanup.resolve();
        nextSessionSnapshot.resolve(unread());
      }
    }
  );

  it('uses the current NodeSeek zero only after checking the lists and never skips unchanged positive totals', async () => {
    useSnapshotClock();
    probePermission.mockResolvedValue(true);
    const stored = mockNotificationPersistence(optedInNodeSeekState({ baselineReady: false, deliveredIds: [] }));
    let id = '';
    const listPage = jest.fn(async () =>
      completeNotificationPage(id ? [sampleReplyNotification('nodeseek', id, 'Alice')] : [])
    );
    mockWorkerListPage(listPage);
    const fetcher = jest.fn(async () => nodeSeekUnreadResponse({ reply: id ? 1 : 0 }));
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher });
    await waitFor(() => expect(stored().sources.nodeseek.baselineReady).toBe(true));
    for (const next of ['', 'one', 'two', 'two']) {
      id = next;
      await actAndWait(() => runtime.current.refreshSnapshots());
      await settleStartedRuntimeTasks(false);
      if (!id) expect(listPage).toHaveBeenCalledTimes(1);
    }
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(listPage).toHaveBeenCalledTimes(4);
    expect(stored().sources.nodeseek.deliveredIds).toEqual(['two', 'one']);
    expect(presentSourceNotification).toHaveBeenCalledTimes(2);
  });

  it('replaces an in-flight read on re-enable and delivers only the first new reply once', async () => {
    useSnapshotClock();
    probePermission.mockResolvedValue(true);
    const stored = mockNotificationPersistence(optedInNodeSeekState());
    const replies = [sampleReplyNotification('nodeseek', 'existing', 'Alice')];
    mockWorkerListPage(async () => completeNotificationPage(replies));
    const old = Promise.withResolvers<Response>();
    const fetcher = jest
      .fn(async () => nodeSeekUnreadResponse({ reply: replies.length }))
      .mockReturnValueOnce(old.promise);
    const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher });
    try {
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await actAndWait(() => runtime.current.setSourceEnabled('nodeseek', false));
      await actAndWait(() => runtime.current.setSourceEnabled('nodeseek', true));
      await waitFor(() => expect(stored().sources.nodeseek.deliveredIds).toEqual(['existing']));
      await act(async () => old.resolve(nodeSeekUnreadResponse({ reply: 99 })));
      expect(runtime.current.hasUnreadNotifications).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(presentSourceNotification).not.toHaveBeenCalled();

      replies.unshift(sampleReplyNotification('nodeseek', 'new', 'Bob'));
      await actAndWait(() => runtime.current.refreshSnapshots());
      await settleStartedRuntimeTasks(false);
      await actAndWait(() => runtime.current.refreshSnapshots());
      await settleStartedRuntimeTasks(false);
      expect(stored().sources.nodeseek.deliveredIds).toEqual(['new', 'existing']);
      expect(presentSourceNotification).toHaveBeenCalledTimes(1);
    } finally {
      old.resolve(nodeSeekUnreadResponse());
    }
  });

  it('holds Android registration and delivery until a provisional read handoff commits', async () => {
    mockNotificationPersistence(optedInNodeSeekState({ deliveredIds: ['known'] }));
    probePermission.mockResolvedValue(true);
    const listPage = jest.fn(async () =>
      completeNotificationPage([sampleReplyNotification('nodeseek', 'new-reply', 'Fixture')])
    );
    mockWorkerListPage(listPage);
    const sessions = nodeSeekSessions('confirmed');
    let handoffPending = true;
    const runtime = await mountNotificationsRuntime({
      sessions,
      visibleNotificationSources: ['nodeseek'],
      appActive: true,
      fetcher: mockNodeSeekUnreadFetcher(),
      privateAccessAllowed: (source, identity, access) =>
        (access === 'foreground-read' || !handoffPending) && defaultPrivateAccessAllowed(sessions, source, identity)
    });
    await waitFor(() => expect(runtime.current.hasUnreadNotifications).toBe(true));
    await settleStartedRuntimeTasks(false);
    expect(runtime.current).toMatchObject({ activeSources: ['nodeseek'], backgroundEnabled: false });
    expectRegistration([], { permissionGranted: true, shouldRun: false });
    expectNoCalls({ listPage, presentSourceNotification });
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual(['known']);

    handoffPending = false;
    await runtime.rerender();
    await waitFor(() => expect(runtime.current.backgroundEnabled).toBe(true));
    expectRegistration(['nodeseek'], { permissionGranted: true, shouldRun: true });
    await waitFor(() => expect(presentSourceNotification).toHaveBeenCalledTimes(1));
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toContain('new-reply');
  });

  it('does not suppress foreground delivery when snapshot persistence fails', async () => {
    mockGrantedNodeSeekDelivery();
    const failure = new Error('storage unavailable');
    recordSnapshot.mockRejectedValueOnce(failure);
    try {
      const runtime = await mountNodeSeekRuntime({ appActive: true, fetcher: mockNodeSeekUnreadFetcher() });
      await waitFor(() =>
        expect(recordSnapshot).toHaveBeenCalledWith(
          'nodeseek',
          'nodeseek:42',
          1,
          expect.any(String),
          expect.any(Function)
        )
      );
      await expect(recordSnapshot.mock.results[0].value).rejects.toBe(failure);
      await waitFor(() =>
        expect(backgroundWorker).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }))
      );
      await waitFor(() => expect(runtime.current.hasUnreadNotifications).toBe(true));
    } finally {
      recordSnapshot.mockReset().mockImplementation(actualNotificationStore().recordNotificationSnapshot);
    }
  });

  it('retains the old dismissal owner on account change and retries it on resume', async () => {
    const stored = optedInNodeSeekState({ deliveredIds: ['reply:known'], notificationIdentifier: 'old-android-id' });
    mockNotificationPersistence(stored);
    probePermission.mockResolvedValue(true);
    const runtime = await mountNodeSeekRuntime({ remoteReady: false });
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
    probePermission.mockResolvedValue(true);
    const runtime = await mountNodeSeekRuntime({
      visibleNotificationSources: allNotificationSources,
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
    const runtime = await mountNodeSeekRuntime({
      visibleNotificationSources: [...allNotificationSources],
      remoteReady: false
    });
    try {
      await waitForState(() => expect(runtime.current.ready).toBe(true));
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

  it('keeps the new aggregate notification request when the previous identity finishes cleanup', async () => {
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify(nodeSeekNotificationState()));
    const runtime = await mountNodeSeekRuntime();
    await waitForState(() => expect(runtime.current.ready).toBe(true));
    const listKey = () =>
      forumQueryKeys.notificationList({
        source: 'all',
        identityKey: runtime.current.identitySignature,
        unreadOnly: false
      });
    const oldKey = listKey();
    const unowned = [...forumQueryKeys.notifications('all'), 'list'];
    appQueryClient.setQueryData(unowned, ['unknown owner']);
    appQueryClient.setQueryData(oldKey, ['old notification']);

    const dismissal = mockBlockedDismissal();
    const pendingList = Promise.withResolvers<string[]>();
    let outcome: Promise<unknown> | undefined;
    try {
      await runtime.update({ sessions: nodeSeekSessions('confirmed', '84') });
      await actAndWait(() => dismissal.started);
      const newKey = listKey();
      expect(newKey).not.toEqual(oldKey);
      const cancel = jest.fn();
      const request = appQueryClient.fetchQuery({
        queryKey: newKey,
        queryFn: ({ signal }) => {
          signal.addEventListener('abort', cancel, { once: true });
          return pendingList.promise;
        }
      });
      outcome = request.catch((error: unknown) => error);
      await act(async () => dismissal.release());
      await waitFor(() => expect(runtime.current.state.sources.nodeseek.identityKey).toBe('nodeseek:84'));
      expect(appQueryClient.getQueryData(oldKey)).toBeUndefined();
      expect(appQueryClient.getQueryData(unowned)).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
      pendingList.resolve(['new notification']);
      await expect(outcome).resolves.toEqual(['new notification']);
      expect(appQueryClient.getQueryData(newKey)).toEqual(['new notification']);
    } finally {
      dismissal.release();
      pendingList.resolve(['new notification']);
      await outcome;
    }
  });

  it('clears the previous account watermark after an explicit logout', async () => {
    mockNotificationPersistence(deliveredNodeSeekState());
    const runtime = await mountNodeSeekRuntime();
    await waitFor(() => expect(runtime.current.activeSources).toContain('nodeseek'));
    const { keys } = seedNodeSeekLists(runtime.current);
    await runtime.update({ sessions: projectTestAccountSessions(createSiteSessionStates()) });

    await waitFor(() => expect(runtime.current.state.sources.nodeseek.identityKey).toBeUndefined());
    expect(runtime.current.state.sources.nodeseek.deliveredIds).toEqual([]);
    for (const key of keys) expect(appQueryClient.getQueryData(key)).toBeUndefined();
  });
});
