import { unexpectedFetch } from '../../helpers/unexpectedFetch';
import {
  renderWithQuery,
  captureVerification,
  authorizedNotificationGateway,
  listAdapter,
  notificationGateway,
  mockListNavigationProps,
  mockNotificationListProbe,
  newAccountListKey,
  notification,
  type FocusTestStackParamList,
  FocusTestStack,
  MutableNotificationRuntime,
  routeRuntime,
  runtimeNotificationGateway,
  privateMessageRow
} from './notificationRouteFixture';
import {
  createLoggedInSession,
  projectTestAccountSessions,
  testAccountUser,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { defaultScheduler, focusManager, notifyManager } from '@tanstack/react-query';
import { Text } from 'react-native';
import { AppDialog, type DialogButton } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import { notificationReadAction } from '@/features/notifications/notificationReadBlocks';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ForumNotification, NotificationMarkResult, NotificationPage } from '@/domain/notifications/models';
import type { SourceErrorInfo } from '@/domain/forum/models';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import { NotificationsRoute } from '@/features/notifications/NotificationRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { defaultNotificationState } from '@/platform/notifications/notificationStore';
import { notificationPermissionGranted } from '@/platform/notifications/notificationSystem';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { type Fetcher } from '@/platform/network/request';
import type { NotificationAdapter, NotificationAdapterAccess } from '@/sources/notificationAdapter';
import { createNotificationGateway, type NotificationAccessReader } from '@/sources/notificationGateway';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { pressTestIds, act, fireEvent, render, waitFor } from '../render';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { completeNotificationPage } from '../../helpers/notificationFixtures';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { expectNoCalls, expectNoTexts, expectTexts } from '../checks';
import { testForumUser } from '../../helpers/topicFixtures';

const notificationsTree = (value: NotificationRouteRuntimeValue, source: NotificationSource | 'all' = 'all') => (
  <NotificationRouteRuntimeProvider value={value}>
    <NavigationContainer>
      <NotificationsRoute
        navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
        route={{ key: 'notifications', name: 'notifications', params: source === 'all' ? undefined : { source } }}
      />
    </NavigationContainer>
  </NotificationRouteRuntimeProvider>
);

function renderNotifications(runtime: NotificationRouteRuntimeValue, source?: NotificationSource | 'all') {
  return renderWithQuery(notificationsTree(runtime, source));
}

function renderFocusableNotifications(
  runtime: NotificationRouteRuntimeValue,
  navigation: ReturnType<typeof createNavigationContainerRef<FocusTestStackParamList>>,
  screen: { initialParams?: FocusTestStackParamList['notifications'] } = {}
) {
  return renderWithQuery(createNotificationStack(screen.initialParams, navigation).tree(runtime));
}

function nodeSeekListGateway({
  getCategories,
  listPage,
  readAccess
}: Pick<NotificationAdapter, 'getCategories' | 'listPage'> & { readAccess: NotificationAccessReader }) {
  return authorizedNotificationGateway({
    adapters: {
      ...notificationAdapters,
      nodeseek: { ...notificationAdapters.nodeseek, getCategories, listPage }
    },
    readAccess
  });
}

function markAllGateway(posts: Fetcher) {
  return nodeSeekListGateway({
    getCategories: async () => [
      { id: 'all', label: '全部消息' },
      { id: 'replies', label: '回复' }
    ],
    listPage: async () => completeNotificationPage([notification]),
    readAccess: () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account', fetcher: posts })
  });
}

function repliesGateway(listPage: NotificationAdapter['listPage']) {
  return nodeSeekListGateway({
    getCategories: async () => [{ id: 'replies', label: '回复' }],
    listPage,
    readAccess: async () => ({
      fetcher: unexpectedFetch,
      identityKey: 'nodeseek:new-account',
      userId: 'new-account'
    })
  });
}

function allMessagesGateway(listPage: NotificationAdapter['listPage']) {
  return nodeSeekListGateway({
    getCategories: async () => [{ id: 'all', label: '全部' }],
    listPage,
    readAccess: () => ({ fetcher: unexpectedFetch, identityKey: 'nodeseek:new-account', userId: 'new-account' })
  });
}

function createNotificationStack(
  initialParams?: FocusTestStackParamList['notifications'],
  navigation = createNavigationContainerRef<FocusTestStackParamList>(),
  initialRouteName: 'Other' | 'notifications' = 'notifications'
) {
  const tree = (value: NotificationRouteRuntimeValue) => (
    <NotificationRouteRuntimeProvider value={value}>
      <NavigationContainer ref={navigation}>
        <FocusTestStack.Navigator initialRouteName={initialRouteName}>
          <FocusTestStack.Screen name="notifications" initialParams={initialParams}>
            {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
          </FocusTestStack.Screen>
          <FocusTestStack.Screen name="NotificationDetail">
            {(props) => <NotificationDetailRoute navigation={props.navigation as never} route={props.route as never} />}
          </FocusTestStack.Screen>
          <FocusTestStack.Screen name="Other">{() => <Text>其他页面</Text>}</FocusTestStack.Screen>
        </FocusTestStack.Navigator>
      </NavigationContainer>
    </NotificationRouteRuntimeProvider>
  );
  return { navigation, tree };
}

function aggregateIdentities(): Record<NotificationSource, string> {
  return { nodeseek: 'nodeseek:1', linuxdo: 'linuxdo:2', yaohuo: 'yaohuo:3' };
}

function aggregateAccess(identities: Record<NotificationSource, string>): NotificationAccessReader {
  return (source) => ({
    fetcher: unexpectedFetch,
    identityKey: identities[source],
    userId: identities[source].split(':')[1]!
  });
}

function aggregateGateway(
  identities: Record<NotificationSource, string>,
  makeAdapter: (source: NotificationSource) => NotificationAdapter
) {
  return authorizedNotificationGateway({
    adapters: {
      nodeseek: makeAdapter('nodeseek'),
      linuxdo: makeAdapter('linuxdo'),
      yaohuo: makeAdapter('yaohuo')
    },
    readAccess: aggregateAccess(identities)
  });
}

function aggregateListGateway(
  identities: Record<NotificationSource, string>,
  pages: Record<'nodeseek' | 'linuxdo', NotificationAdapter['listPage']>
) {
  return aggregateGateway(identities, (source) =>
    source === 'yaohuo' ? emptyNotificationAdapter() : listAdapter({ listPage: pages[source] })
  );
}

const twoSiteSignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';

function twoSiteRuntime(
  gateway: NotificationRouteRuntimeValue['gateway'],
  identities: Record<'nodeseek' | 'linuxdo', string>,
  identitySignature = twoSiteSignature
): NotificationRouteRuntimeValue {
  return {
    ...routeRuntime(gateway),
    visibleNotificationSources: ['nodeseek', 'linuxdo'],
    activeSources: ['nodeseek', 'linuxdo'],
    identityKeys: { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo },
    identitySignature
  };
}

function nodeSeekAndLinuxDoInbox(gateway: NotificationRouteRuntimeValue['gateway']) {
  return {
    ...routeRuntime(gateway),
    activeSources: ['nodeseek', 'linuxdo'],
    identityKeys: { nodeseek: 'nodeseek:new-account', linuxdo: 'linuxdo:user' },
    identitySignature: 'linuxdo:user|nodeseek:new-account'
  } satisfies NotificationRouteRuntimeValue;
}

function trackReadBlocks(runtime: NotificationRouteRuntimeValue) {
  const publish = React.createRef<(runtime: NotificationRouteRuntimeValue) => void>();
  const fixture = { runtime, publish };
  const update = (source: NotificationSource, epoch: number, error?: SourceErrorInfo) => {
    if (epoch !== fixture.runtime.sessionEpochs[source]) return;
    const readBlocks = { ...fixture.runtime.readBlocks };
    if (error) readBlocks[source] = error;
    else delete readBlocks[source];
    fixture.runtime = { ...fixture.runtime, readBlocks };
    publish.current?.(fixture.runtime);
  };
  runtime.clearReadBlock = jest.fn((source: NotificationSource, epoch: number) => update(source, epoch));
  runtime.getReadBlock = (source) => fixture.runtime.readBlocks[source];
  runtime.reportReadError = jest.fn((source: NotificationSource, error: SourceErrorInfo, epoch: number) => {
    if (notificationReadAction(error) !== 'retry') update(source, epoch, error);
  });
  return fixture;
}

type InboxView = Awaited<ReturnType<typeof render>>;

function expectNoLoginPrompt(view: InboxView) {
  expect(view.queryByRole('header', { name: '登录后查看消息' })).toBeNull();
  expect(view.queryAllByRole('button', { name: /^去登录 / })).toHaveLength(0);
}

async function loadNextMessages(view: InboxView, ...titles: string[]) {
  for (const title of titles) {
    await fireEvent.press(view.getByTestId('notification-list-end'));
    expect(await view.findByText(title)).toBeTruthy();
  }
}

async function openNextPage(view: InboxView, expectedTitle: string) {
  await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
  await loadNextMessages(view, expectedTitle);
}

function aggregateListKey(identityKey: string) {
  return forumQueryKeys.notificationList({ source: 'all', categoryId: null, identityKey, unreadOnly: false });
}

function unconfirmedAggregateRuntime(
  gateway: NotificationRouteRuntimeValue['gateway'],
  identityKeys: NotificationRouteRuntimeValue['identityKeys'],
  identitySignature: string
) {
  const runtime = routeRuntime(gateway);
  runtime.activeSources = [];
  runtime.identityKeys = identityKeys;
  runtime.identitySignature = identitySignature;
  for (const site of notificationSources) {
    runtime.sessions[site] = { ...runtime.sessions[site], identityTrust: 'unknown' };
  }
  return runtime;
}

function confirmSources(runtime: NotificationRouteRuntimeValue, sources: NotificationSource[]) {
  const activeSources = notificationSources.filter(
    (site) => runtime.activeSources.includes(site) || sources.includes(site)
  );
  const sessions = { ...runtime.sessions };
  for (const site of sources) {
    sessions[site] = { ...sessions[site], isLoggedIn: true, identityTrust: 'confirmed' };
  }
  return { ...runtime, activeSources, sessions };
}

function singleNotificationPage(
  source: NotificationSource,
  id: string,
  title: string,
  cursor: string | null = null
): NotificationPage {
  return completeNotificationPage([{ ...notification, source, id, title }], cursor);
}

function titledPage(
  source: NotificationSource,
  title: string,
  cursor: string | null = null,
  quality: NotificationPage['quality'] = 'complete'
): NotificationPage {
  return { ...singleNotificationPage(source, title, title, cursor), quality };
}

function emptyNotificationAdapter() {
  return listAdapter({
    listPage: jest.fn(async () => completeNotificationPage())
  });
}

function pendingLinuxDoRuntime(
  gateway: NotificationRouteRuntimeValue['gateway'],
  identities: Record<NotificationSource, string>
) {
  const states = createSiteSessionStates();
  for (const site of ['nodeseek', 'linuxdo'] as const) {
    states[site] = {
      ...states[site],
      status: 'logged-in',
      currentUser: { ...testAccountUser(site), id: identities[site].split(':')[1]! }
    };
  }
  const currentRuntime = twoSiteRuntime(gateway, identities);
  currentRuntime.activeSources = ['nodeseek'];
  currentRuntime.sessions = projectTestAccountSessions(states);
  currentRuntime.sessions.linuxdo = { ...currentRuntime.sessions.linuxdo, identityTrust: 'unknown' };
  return currentRuntime;
}
function linuxDoInbox(
  fetcher: Fetcher,
  requestAccountRecheck = jest.fn(() => undefined)
): NotificationRouteRuntimeValue {
  const gateway = authorizedNotificationGateway({
    requestAccountRecheck,
    readAccess: () => ({ identityKey: 'linuxdo:user', userId: 'user', username: 'alice', fetcher })
  });
  return {
    ...routeRuntime(gateway),
    activeSources: ['linuxdo'],
    identityKeys: { linuxdo: 'linuxdo:user' },
    identitySignature: 'linuxdo:user'
  };
}

function linuxDoAggregateInbox(read: (path: string) => Promise<Response>) {
  const paths: string[] = [];
  const requestAccountRecheck = jest.fn(() => undefined);
  const runtime = linuxDoInbox(async (input) => {
    const path = new URL(input).pathname;
    paths.push(path);
    return read(path);
  }, requestAccountRecheck);
  return { runtime, paths, requestAccountRecheck };
}

const linuxDoAggregatePaths = ['/chat/api/me/channels', '/notifications'];
function emptyChatDirectory() {
  return jsonTextResponse({ direct_message_channels: [], public_channels: [], tracking: { channel_tracking: {} } });
}

function nodeSeekPage(index: 1 | 2 | 3, refreshed = false) {
  const prefix = refreshed ? 'ns-r' : 'ns-';
  const title = refreshed ? 'NodeSeek 刷新第 ' : 'NodeSeek 第 ';
  return singleNotificationPage(
    'nodeseek',
    prefix + index,
    title + index + ' 页',
    index === 3 ? null : prefix + (index + 1)
  );
}

async function startLinuxDoBackfill(trigger: 'retry' | 'restore', nodeseek: NotificationAdapter['listPage']) {
  const identities = aggregateIdentities();
  const first = Promise.withResolvers<NotificationPage>();
  const cursors: (string | null | undefined)[] = [];
  const gateway = aggregateListGateway(identities, {
    nodeseek,
    linuxdo: async ({ cursor }) => {
      cursors.push(cursor);
      if (!cursor) return first.promise;
      if (cursor === 'ld-2') return singleNotificationPage('linuxdo', 'ld-2', 'linuxdo 第 2 页', 'ld-3');
      if (cursor === 'ld-3') return singleNotificationPage('linuxdo', 'ld-3', 'linuxdo 第 3 页');
      return completeNotificationPage();
    }
  });
  const runtime = pendingLinuxDoRuntime(gateway, identities);
  const confirm = () => view.rerender(notificationsTree(confirmSources(runtime, ['linuxdo'])));
  runtime.reconcileAccountStatus = async (candidate) => {
    if (candidate === 'linuxdo') await confirm();
    return { status: 'same', session: createSiteSessionStates()[candidate] };
  };
  const view = await renderNotifications(runtime);
  expect(await view.findByText('NodeSeek 第 1 页')).toBeTruthy();
  if (trigger === 'retry') await fireEvent.press(view.getByRole('button', { name: '重试账号核对 linux.do' }));
  else await confirm();
  await waitFor(() => expect(cursors).toEqual([undefined]));
  async function finishBackfill() {
    await act(async () => first.resolve(singleNotificationPage('linuxdo', 'ld-1', 'linuxdo 第 1 页', 'ld-2')));
  }
  async function readRemaining() {
    expect(await view.findByText('linuxdo 第 1 页')).toBeTruthy();
    expect(view.queryByText(/重复的消息分页/)).toBeNull();
    await openNextPage(view, 'linuxdo 第 2 页');
    await openNextPage(view, 'linuxdo 第 3 页');
    expect(cursors).toEqual([undefined, 'ld-2', 'ld-3']);
    expect(view.queryByText(/重复的消息分页/)).toBeNull();
  }
  return { view, cursors, finishBackfill, readRemaining };
}

function renderSourceNotifications(runtime: NotificationRouteRuntimeValue, source: NotificationSource) {
  return renderWithQuery(createNotificationStack({ source }).tree(runtime));
}

async function renderNodeSeekInbox(fetcher: Fetcher, id: string, name: string, initial: 'Other' | 'notifications') {
  const { navigation, tree } = createNotificationStack(undefined, undefined, initial);
  const sessions = projectTestAccountSessions(
    createSiteSessionStates({
      nodeseek: createLoggedInSession('nodeseek', { currentUser: testForumUser('nodeseek', id, name) })
    })
  );
  const options = {
    appActive: true,
    hasCommittedSourceSettings: true,
    visibleNotificationSources: ['nodeseek'] as const,
    persistedNotificationAccess: { enabled: ['nodeseek'] as const, disableCounts: {} },
    fetcher,
    getLinuxDoUserAgent: () => 'test',
    getNodeSeekUserAgent: () => 'test',
    onSessionExpired: jest.fn(),
    checkRestoredAccount: jest.fn(() => undefined),
    requestAccountRecheck: jest.fn(() => undefined),
    openSource: () => true,
    notify: jest.fn(),
    privateAccessAllowed: () => true,
    remoteReady: true,
    sessionsReady: true,
    sessionEpochs: initialForumSessionEpochs,
    sessions
  };
  const services = routeRuntime();
  const inbox = React.createRef<ReturnType<typeof useNotificationsRuntime>>();
  function Harness() {
    const runtime = useNotificationsRuntime(options);
    React.useImperativeHandle(inbox, () => runtime);
    return tree({ ...services, ...runtime });
  }
  const view = await renderWithQuery(<Harness />);
  return { view, navigation, inbox };
}

function confirmMarkAll() {
  return jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
    buttons?.find((button) => button.text === '确认')?.onPress?.();
  });
}
describe('notification list route', () => {
  it('keeps a restored account pending without private reads and leaves failures to manual retry', async () => {
    const gateway = notificationGateway();
    const runtime = routeRuntime(gateway);
    runtime.activeSources = [];
    runtime.visibleNotificationSources = ['nodeseek', 'linuxdo'];
    for (const source of runtime.visibleNotificationSources)
      runtime.sessions[source] = {
        ...runtime.sessions[source],
        identityTrust: 'unknown',
        restoredAccountPending: true
      };
    const view = await renderNotifications(runtime, 'linuxdo');
    expect(view.queryByRole('button', { name: '重试账号核对' })).toBeNull();
    const failed = {
      ...runtime,
      sessions: {
        ...runtime.sessions,
        linuxdo: { ...runtime.sessions.linuxdo, restoredAccountPending: undefined, lastError: 'offline' }
      }
    };
    await view.rerender(notificationsTree(failed, 'linuxdo'));
    await view.rerender(notificationsTree({ ...failed }, 'linuxdo'));
    expect(runtime.reconcileAccountStatus).not.toHaveBeenCalled();
    expectNoCalls({ categories: gateway.getCategories, list: gateway.listPage, aggregate: gateway.listAllPage });
    await fireEvent.press(view.getByRole('button', { name: '重试账号核对' }));
    expect(runtime.reconcileAccountStatus).toHaveBeenCalledWith('linuxdo');
  });
  describe('NodeSeek unread counts', () => {
    let persisted: string | null;
    let unmount: (() => Promise<void>) | undefined;
    beforeEach(() => {
      persisted = null;
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
    });
    afterEach(async () => {
      await unmount?.();
      unmount = undefined;
      jest.useRealTimers();
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => null);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async () => undefined);
      jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
    });
    const saved = () => JSON.parse(persisted!).sources.nodeseek;

    it('shows and clears a read block without changing the active account or reloading the list', async () => {
      const { view, inbox } = await renderNodeSeekInbox(
        async (url) => jsonTextResponse(url.endsWith('/unread-count') ? { reply: 0 } : { data: [] }),
        '42',
        'alice',
        'notifications'
      );
      unmount = view.unmount;
      await view.findByText('暂无消息');
      const { reportReadError, clearReadBlock, sessionEpochs, gateway } = inbox.current!;
      const reload = jest.spyOn(gateway, 'listAllPage');
      const verify = { name: '去验证 NodeSeek' };
      await act(async () =>
        reportReadError('nodeseek', { kind: 'verification-required', message: '请完成验证' }, sessionEpochs.nodeseek)
      );
      expect(view.getByRole('button', verify)).toBeTruthy();
      await act(async () => clearReadBlock('nodeseek', sessionEpochs.nodeseek));
      expect(view.queryByRole('button', verify)).toBeNull();
      expect(view.getByText('暂无消息')).toBeTruthy();
      expect(reload).not.toHaveBeenCalled();
    });

    it.each(['storage', 'permission'] as const)(
      'recovers a %s initialization failure through the real route retry',
      async (failure) => {
        const stored = defaultNotificationState();
        stored.sources.nodeseek.identityKey = 'nodeseek:42';
        stored.sources.nodeseek.baselineReady = true;
        stored.sources.nodeseek.deliveredIds = ['existing-watermark'];
        persisted = JSON.stringify(stored);
        if (failure === 'storage')
          jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('injected storage read'));
        else jest.mocked(notificationPermissionGranted).mockRejectedValueOnce(new Error('injected permission probe'));
        const { view } = await renderNodeSeekInbox(
          async (url) => jsonTextResponse(url.endsWith('/unread-count') ? { reply: 0 } : { data: [] }),
          '42',
          'alice',
          'notifications'
        );
        unmount = view.unmount;
        await waitFor(() => expect(view.getByText('重试通知初始化')).toBeTruthy());
        expectNoLoginPrompt(view);
        if (failure === 'storage') expect(saved().deliveredIds).toEqual(['existing-watermark']);
        await fireEvent.press(view.getByText('重试通知初始化'));
        await waitFor(() => expect(view.queryByText('重试通知初始化')).toBeNull());
        await waitFor(() => expect(view.getByText('暂无消息')).toBeTruthy());
        expect(saved().deliveredIds).toEqual(['existing-watermark']);
      }
    );

    const emptyCounts = { atMe: 0, reply: 0, message: 0 };
    async function openBadgeSession(counts: typeof emptyCounts, markViewed: Fetcher, firstRead?: Promise<Response>) {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const snapshots: (typeof emptyCounts)[] = [];
      const fetcher: Fetcher = async (url, init) => {
        if (url.endsWith('/unread-count')) {
          snapshots.push({ ...counts });
          if (firstRead && snapshots.length === 1) return firstRead;
          return jsonTextResponse(counts);
        }
        if (url.includes('/markViewed')) return markViewed(url, init);
        if (url.endsWith('/message/with/9'))
          return jsonTextResponse({ msgArray: [privateMessageRow(20), privateMessageRow(21)] });
        if (new URL(url).pathname.endsWith('/list')) return jsonTextResponse({ data: [] });
        throw new Error(`Unexpected request: ${url}`);
      };
      const { view, navigation, inbox } = await renderNodeSeekInbox(fetcher, 'read-badge', 'reader', 'Other');
      unmount = view.unmount;
      const badge = (count: number) => waitFor(() => expect(inbox.current?.hasUnreadNotifications).toBe(count > 0));
      const back = () => act(async () => navigation.goBack());
      const openInbox = () => act(async () => navigation.navigate('notifications'));
      const openDetail = (item: ForumNotification) =>
        act(async () =>
          navigation.navigate('NotificationDetail', { notification: item, identityKey: 'nodeseek:read-badge' })
        );
      const readReply = () =>
        openDetail({ ...notification, id: 'reply:read-badge', remoteReadId: '1', remoteGroup: 'reply-to-me' });
      async function markAll() {
        await openInbox();
        await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
        const button = await view.findByText('全部已读');
        const alert = confirmMarkAll();
        try {
          await fireEvent.press(button);
        } finally {
          alert.mockRestore();
        }
      }
      async function expectUnread(count: number) {
        await badge(count);
        await waitFor(() => expect(saved().unreadCount).toBe(count));
      }
      if (firstRead) await waitFor(() => expect(snapshots).toHaveLength(1));
      else await badge(counts.atMe + counts.reply + counts.message);
      return { view, navigation, snapshots, back, openInbox, openDetail, readReply, markAll, badge, expectUnread };
    }
    it('joins the pending badge read on entry and refreshes on the next visit', async () => {
      const first = Promise.withResolvers<Response>();
      const counts = { ...emptyCounts, reply: 3 };
      const session = await openBadgeSession(counts, unexpectedFetch, first.promise);
      try {
        await session.openInbox();
        await act(async () => first.resolve(jsonTextResponse(counts)));
        await session.expectUnread(3);
        expect(session.snapshots).toHaveLength(1);
        await session.back();
        counts.reply = 1;
        await session.openInbox();
        await session.expectUnread(1);
        expect(session.snapshots).toHaveLength(2);
      } finally {
        first.resolve(jsonTextResponse(counts));
      }
    });
    it('replaces the old snapshot after a private conversation is read', async () => {
      const first = Promise.withResolvers<Response>();
      const counts = { ...emptyCounts, message: 2 };
      const mark = jest.fn<Fetcher>(async () => {
        counts.message = 0;
        return jsonTextResponse({ success: true });
      });
      const session = await openBadgeSession(counts, mark, first.promise);
      await session.openDetail({
        ...notification,
        id: 'conversation:9',
        kind: 'private-message',
        unread: false,
        target: { type: 'private-conversation', conversationId: '9' }
      });
      await waitFor(() => expect(mark.mock.calls[0]?.[0]).toMatch(/\/message\/markViewed$/));
      await act(async () => first.resolve(jsonTextResponse({ ...emptyCounts, message: 2 })));
      await waitFor(() => expect(session.snapshots).toHaveLength(2));
      await session.badge(0);
      await session.back();
      await session.expectUnread(0);
    });
    it.each([
      ['read', 0],
      ['read', 1],
      ['read', 2],
      ['mark all', 0]
    ] as const)('uses the server count after backing out of %s with %i unread', async (action, remaining) => {
      const counts = { ...emptyCounts, reply: 2 };
      let write: AbortSignal | undefined;
      const session = await openBadgeSession(counts, async (_url, init) => {
        // The server already applied the write. Back cancels receipt of the response.
        counts.reply = remaining;
        write = init?.signal || undefined;
        return new Promise<Response>((_, reject) =>
          write?.addEventListener('abort', () => reject(new Error('操作已取消')), { once: true })
        );
      });
      if (action === 'read') await session.readReply();
      else await session.markAll();
      await waitFor(() => expect(write).toBeDefined());
      const snapshotKey = forumQueryKeys.notificationSnapshot({
        source: 'nodeseek',
        identityKey: 'nodeseek:read-badge',
        sessionEpoch: 0
      });
      const reads = session.snapshots.length;
      const updates = appQueryClient.getQueryState(snapshotKey)!.dataUpdateCount;
      await session.back();
      expect(write?.aborted).toBe(true);
      await waitFor(() => expect(session.snapshots.length).toBeGreaterThan(reads));
      await waitFor(() => expect(appQueryClient.getQueryState(snapshotKey)?.dataUpdateCount).toBeGreaterThan(updates));
      await session.expectUnread(remaining);
    });
  });

  it.each(['foreground', 'background', 'resumed'] as const)(
    'keeps a notification retry login intent with its original foreground visit after %s',
    async (visit) => {
      const fetcher = jest.fn(async () => new Response('{"errors":["请求受限"]}', { status: 429 }));
      const gateway = authorizedNotificationGateway({
        readAccess: () => ({ identityKey: 'nodeseek:42', userId: '42', fetcher })
      });
      const accountCheck = Promise.withResolvers<AccountReconcileResult>();
      let runtime: NotificationRouteRuntimeValue = {
        ...routeRuntime(gateway),
        visibleNotificationSources: ['nodeseek'],
        activeSources: ['nodeseek'],
        identityKeys: { nodeseek: 'nodeseek:42' },
        identitySignature: 'nodeseek:42',
        reconcileAccountStatus: jest.fn(() => accountCheck.promise)
      };
      const { navigation, tree: renderStack } = createNotificationStack();
      const tree = () => renderStack(runtime);
      const view = await renderWithQuery(tree());
      try {
        const retry = await view.findByRole('button', { name: '重试 NodeSeek' });
        const listRequests = fetcher.mock.calls.length;
        await fireEvent.press(retry);
        expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
        expect(runtime.openAccountSurface).not.toHaveBeenCalled();
        if (visit !== 'foreground') {
          await act(async () => focusManager.setFocused(false));
          expect(navigation.getCurrentRoute()?.name).toBe('notifications');
          if (visit === 'resumed') await act(async () => focusManager.setFocused(true));
        }
        await actResolveAndWait(accountCheck, () => accountCheck.promise, {
          status: 'anonymous',
          session: createSiteSessionStates().nodeseek
        });
        if (visit === 'foreground') {
          expect(runtime.openAccountSurface).toHaveBeenCalledWith('nodeseek', '登录已失效，请重新登录。');
        } else {
          expect(runtime.openAccountSurface).not.toHaveBeenCalled();
          await act(async () => focusManager.setFocused(true));
          runtime = {
            ...runtime,
            activeSources: [],
            identityKeys: {},
            identitySignature: 'none',
            sessionEpochs: { ...runtime.sessionEpochs, nodeseek: 1 }
          };
          await view.rerender(tree());
          await fireEvent.press(await view.findByRole('button', { name: '去登录 NodeSeek' }));
          expect(runtime.openAccountSurface).toHaveBeenCalledTimes(1);
        }
        expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
        expect(fetcher).toHaveBeenCalledTimes(listRequests);
      } finally {
        accountCheck.resolve({ status: 'stale' });
        await act(async () => focusManager.setFocused(true));
      }
    }
  );

  it.each(['shared', 'separate'] as const)(
    'resumes an explicit retry after returning while an older account check is pending (%s)',
    async (mode) => {
      const accountCheck = Promise.withResolvers<AccountReconcileResult>();
      const previous = mode === 'shared' ? accountCheck : Promise.withResolvers<AccountReconcileResult>();
      const retryResponse = Promise.withResolvers<Response>();
      let retryRead = false;
      const inbox = linuxDoAggregateInbox(async (path) => {
        if (retryRead) return path === '/chat/api/me/channels' ? emptyChatDirectory() : retryResponse.promise;
        throw new Error('连接中断');
      });
      const runtime = {
        ...inbox.runtime,
        reconcileAccountStatus: jest.fn(() => accountCheck.promise).mockReturnValueOnce(previous.promise)
      } satisfies NotificationRouteRuntimeValue;
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const view = await renderFocusableNotifications(runtime, navigation);
      try {
        await waitFor(() => expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy());
        await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
        expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
        await act(async () => navigation.navigate('Other'));
        await act(async () => navigation.goBack());
        await waitFor(() => expect(appQueryClient.isFetching()).toBe(0));
        await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
        expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(2);

        const readsBeforeRetry = inbox.paths.length;
        if (mode === 'separate') {
          await actResolveAndWait(previous, () => previous.promise, {
            status: 'anonymous',
            session: createSiteSessionStates().linuxdo
          });
          expect(runtime.openAccountSurface).not.toHaveBeenCalled();
          expect(inbox.paths).toHaveLength(readsBeforeRetry);
        }
        retryRead = true;
        await actResolveAndWait(accountCheck, () => accountCheck.promise, {
          status: 'same',
          session: createLoggedInSession('linuxdo', { currentUser: testForumUser('linuxdo', 'user', 'alice') })
        });
        await waitFor(() => expect(inbox.paths.slice(readsBeforeRetry).sort()).toEqual(linuxDoAggregatePaths));
        await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
        expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(2);
        expect(runtime.openAccountSurface).not.toHaveBeenCalled();
        await actResolveAndWait(retryResponse, () => retryResponse.promise, jsonTextResponse({ notifications: [] }));
        await waitFor(() => expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull());
        expect(inbox.paths.slice(readsBeforeRetry).sort()).toEqual(linuxDoAggregatePaths);
        expect(inbox.requestAccountRecheck).not.toHaveBeenCalled();
        expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(2);
        expect(runtime.notify).not.toHaveBeenCalled();
      } finally {
        previous.resolve({ status: 'stale' });
        accountCheck.resolve({ status: 'stale' });
        retryResponse.resolve(jsonTextResponse({ notifications: [] }));
      }
    }
  );

  it.each(['categories', 'list'] as const)(
    'recovers the exact LinuxDo %s read through the existing verification surface',
    async (failedRead) => {
      let challenged = true;
      const fetcher = jest.fn(async (input: RequestInfo | URL) => {
        const categories = String(input).includes('/site.json');
        if (challenged && categories === (failedRead === 'categories')) {
          return new Response('<title>Just a moment...</title>', {
            status: 403,
            headers: { 'content-type': 'text/html' }
          });
        }
        return jsonTextResponse(categories ? { notification_types: {} } : { notifications: [] }, {
          headers: { 'content-type': 'application/json' }
        });
      });
      const runtime = linuxDoInbox(fetcher);
      const verification = captureVerification(runtime);
      const view = await renderNotifications(runtime, 'linuxdo');
      await waitFor(() => expect(view.getByRole('button', { name: '去验证 linux.do' })).toBeTruthy());
      const beforeOpen = fetcher.mock.calls.length;
      await fireEvent.press(view.getByRole('button', { name: '去验证 linux.do' }));
      expect(fetcher).toHaveBeenCalledTimes(beforeOpen);
      const { recovery } = verification;
      expect(recovery).toBeDefined();
      challenged = false;
      await act(async () => expect(await recovery!.resume()).toBe('completed'));
      await waitFor(() => expect(view.queryByRole('button', { name: '去验证 linux.do' })).toBeNull());
      expect(
        fetcher.mock.calls.filter(([url]) =>
          String(url).includes(failedRead === 'categories' ? '/site.json' : '/notifications')
        )
      ).toHaveLength(2);
      await view.unmount();
      const settledCalls = fetcher.mock.calls.length;
      expect(await recovery!.resume()).toBe('stale');
      expect(fetcher).toHaveBeenCalledTimes(settledCalls);
    }
  );

  it.each([
    [403, 'same'],
    [429, 'anonymous'],
    [403, 'verification'],
    [429, 'unknown']
  ] satisfies [number, 'same' | 'anonymous' | 'verification' | 'unknown'][])(
    'checks ambiguous HTTP %s once and handles %s without guessing expired login',
    async (status, outcome) => {
      let failed = true;
      const inbox = linuxDoAggregateInbox(async (path) => {
        if (failed) return jsonTextResponse({ errors: ['请求受限'] }, { status });
        return path === '/chat/api/me/channels' ? emptyChatDirectory() : jsonTextResponse({ notifications: [] });
      });
      const { promise, resolve: finishCheck } = Promise.withResolvers<AccountReconcileResult>();
      const runtime = {
        ...inbox.runtime,
        reconcileAccountStatus: jest.fn(() => promise)
      } satisfies NotificationRouteRuntimeValue;
      const view = await renderNotifications(runtime);
      await waitFor(() => expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy());
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
      expect(inbox.paths.toSorted()).toEqual(linuxDoAggregatePaths);
      const readsBeforeRetry = inbox.paths.length;
      failed = false;
      await act(async () =>
        finishCheck(
          outcome === 'same' || outcome === 'anonymous'
            ? { status: outcome, session: createSiteSessionStates().linuxdo }
            : {
                status: 'unknown',
                error: '核对未完成',
                errorInfo: {
                  kind: outcome === 'verification' ? 'verification-required' : 'ordinary',
                  message: '核对未完成'
                }
              }
        )
      );
      if (outcome === 'same') {
        await waitFor(() => expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull());
        expect(view.getByText('暂无消息')).toBeTruthy();
        expect(runtime.openAccountSurface).not.toHaveBeenCalled();
      } else {
        if (outcome === 'unknown') {
          expect(runtime.openAccountSurface).not.toHaveBeenCalled();
          expect(runtime.notify).toHaveBeenCalledWith(expect.stringContaining('账号状态暂不可确认'));
        } else
          expect(runtime.openAccountSurface).toHaveBeenCalledWith(
            'linuxdo',
            expect.any(String),
            ...(outcome === 'verification' ? [expect.objectContaining({ resume: expect.any(Function) })] : [])
          );
      }
      expect(inbox.paths.slice(readsBeforeRetry).sort()).toEqual(outcome === 'same' ? linuxDoAggregatePaths : []);
      expect(inbox.requestAccountRecheck).not.toHaveBeenCalled();
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
    }
  );

  it('falls back to All without mounting a source reader when a route parameter is disabled', async () => {
    const gateway = notificationGateway();
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: [],
      visibleNotificationSources: []
    } as NotificationRouteRuntimeValue;

    const view = await renderNotifications(runtime, 'nodeseek');

    expect(view.getByTestId('notification-source-all').props.accessibilityState.selected).toBe(true);
    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(gateway.getCategories).not.toHaveBeenCalled();
    expect(gateway.listAllPage).not.toHaveBeenCalled();
    expect(gateway.listPage).not.toHaveBeenCalled();
  });

  it('aborts a selected source reader and returns to All when that source is disabled', async () => {
    let categorySignal: AbortSignal | undefined;
    const gateway = notificationGateway({
      getCategories: jest.fn((_source: string, _identityKey: string, signal: AbortSignal) => {
        categorySignal = signal;
        return new Promise<never>(() => undefined);
      })
    });
    let runtime = routeRuntime(gateway);
    const screen = () => notificationsTree(runtime, 'nodeseek');
    const view = await renderWithQuery(screen());
    await waitFor(() => expect(categorySignal).toBeDefined());

    runtime = { ...runtime, activeSources: [], visibleNotificationSources: [] };
    await act(async () => view.rerender(screen()));

    await waitFor(() => expect(categorySignal?.aborted).toBe(true));
    expect(view.getByTestId('notification-source-all').props.accessibilityState.selected).toBe(true);
    expect(view.queryByTestId('notification-source-nodeseek')).toBeNull();
  });

  it('retries category discovery before reading a selected source list', async () => {
    const getCategories = jest
      .fn<() => Promise<{ id: string; label: string }[]>>()
      .mockRejectedValueOnce(new Error('分类读取失败'))
      .mockResolvedValueOnce([{ id: 'all', label: '全部' }]);
    const listPage = jest.fn(async () => completeNotificationPage());
    const gateway = notificationGateway({ getCategories, listPage });

    const view = await renderNotifications(routeRuntime(gateway), 'nodeseek');

    await waitFor(() => expect(view.getByRole('button', { name: '重试 NodeSeek' })).toBeTruthy());
    expect(view.queryByRole('status', { name: '加载中' })).toBeNull();
    expect(listPage).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
    await waitFor(() => expect(view.getByTestId('notification-category-all')).toBeTruthy());
    await waitFor(() => expect(listPage).toHaveBeenCalledTimes(1));
    expect(getCategories).toHaveBeenCalledTimes(2);
  });

  it('keeps cached messages in every commit when switching to a source default category', async () => {
    const cachedMessages = {
      all: { ...notification, id: 'reply:aggregate', title: '聚合列表里的回复' },
      nodeseek: { ...notification, id: 'reply:nodeseek', title: 'NodeSeek 列表里的回复' },
      linuxdo: { ...notification, source: 'linuxdo', id: 'reply:linuxdo', title: 'linux.do 列表里的回复' }
    } satisfies Record<'all' | 'nodeseek' | 'linuxdo', ForumNotification>;
    const gateway = notificationGateway({
      listAllPage: jest.fn(async () => ({
        qualities: {},
        items: [cachedMessages.all],
        pages: {},
        errors: {},
        nextCursors: {},
        hasMore: false
      })),
      listPage: jest.fn(async (source: NotificationSource) => {
        if (source === 'yaohuo') throw new Error('Unexpected source');
        return completeNotificationPage([cachedMessages[source]]);
      })
    });
    const runtime = nodeSeekAndLinuxDoInbox(gateway);
    for (const source of ['all', 'nodeseek', 'linuxdo'] as const) {
      const identityKey = source === 'all' ? runtime.identitySignature : runtime.identityKeys[source];
      const categoryId = source === 'nodeseek' ? 'inbox' : 'recent';
      if (source !== 'all') {
        appQueryClient.setQueryData(forumQueryKeys.notificationCategories({ source, identityKey }), [
          { id: categoryId, label: '全部' }
        ]);
      }
      appQueryClient.setQueryData(
        forumQueryKeys.notificationList({
          source,
          identityKey,
          categoryId: source === 'all' ? null : categoryId,
          unreadOnly: false
        }),
        {
          pages: [
            {
              items: [cachedMessages[source]],
              errors: {},
              hasMore: false,
              nextPage: {}
            }
          ],
          pageParams: [{}]
        }
      );
    }
    const view = await renderNotifications(runtime);
    const commits: unknown[][] = [];
    mockNotificationListProbe.onCommit = (data) => commits.push(data);
    try {
      for (const source of ['nodeseek', 'linuxdo', 'all', 'nodeseek'] as const) {
        commits.length = 0;
        await fireEvent.press(view.getByTestId(`notification-source-${source}`));
        expect(commits.length).toBeGreaterThan(0);
        const { id, title } = cachedMessages[source];
        for (const items of commits) {
          expect(items).toEqual([expect.objectContaining({ id, source: cachedMessages[source].source })]);
        }
        expect(view.getByText(title)).toBeVisible();
        expect(view.queryByText('暂无消息')).toBeNull();
      }
      expect(gateway.listPage).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ categoryId: '' }));
    } finally {
      mockNotificationListProbe.onCommit = undefined;
    }
  });

  it('ignores an obsolete notification destination until the current receipt is focused on its own source', async () => {
    const runtime = routeRuntime();
    runtime.activeSources = [];
    const arriving = runtime.notificationOpen.arrived;
    runtime.notificationOpen.isCurrent = (receipt) => receipt === 'current';
    const { navigation, tree } = createNotificationStack({ source: 'nodeseek', openReceiptId: 'expired' });
    const view = await renderWithQuery(tree(runtime));
    expect(view.getByTestId('notification-source-all').props.accessibilityState.selected).toBe(true);
    expect(arriving).not.toHaveBeenCalled();
    try {
      await act(async () => focusManager.setFocused(false));
      await act(async () => navigation.navigate('notifications', { source: 'nodeseek', openReceiptId: 'current' }));
      expect(arriving).not.toHaveBeenCalled();
      await act(async () => focusManager.setFocused(true));
      await waitFor(() => expect(arriving).toHaveBeenCalledWith('current', 'nodeseek'));
      expect(view.getByTestId('notification-source-nodeseek').props.accessibilityState.selected).toBe(true);
      expect(arriving).toHaveBeenCalledTimes(1);
      expect(navigation.getCurrentRoute()?.params).toEqual({ source: undefined, openReceiptId: undefined });
    } finally {
      focusManager.setFocused(true);
    }
  });

  it('does not clear the route or confirm a superseded tap while a newer tap targets the same site', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const runtime = routeRuntime();
    runtime.activeSources = [];
    let current = 'first';
    runtime.notificationOpen.isCurrent = (receipt) => receipt === current;
    const initial = { source: 'nodeseek', openReceiptId: current } as const;
    const { navigation, tree } = createNotificationStack(initial);
    await renderWithQuery(tree(runtime));
    current = 'second';
    await act(async () => jest.advanceTimersByTimeAsync(16));
    expect(runtime.notificationOpen.arrived).not.toHaveBeenCalled();
    expect(navigation.getCurrentRoute()?.params).toEqual(initial);
    await act(async () => navigation.navigate('notifications', { source: 'nodeseek', openReceiptId: current }));
    await waitFor(() => expect(runtime.notificationOpen.arrived).toHaveBeenCalledWith('second', 'nodeseek'));
    expect(runtime.notificationOpen.arrived).toHaveBeenCalledTimes(1);
    expectNoCalls({ categories: runtime.gateway.getCategories, list: runtime.gateway.listPage });
  });

  it('scopes list queries by category and consumes repeated site intents without losing manual site changes', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

    const getCategories = jest.fn(async (source: string) =>
      source === 'nodeseek'
        ? [
            { id: 'inbox', label: '全部' },
            { id: 'messages', label: '私信' }
          ]
        : [
            { id: 'recent', label: '所有通知' },
            { id: 'replies', label: '回复' }
          ]
    );
    const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () =>
      completeNotificationPage()
    );
    const gateway = notificationGateway({ getCategories, listPage });
    const runtime = routeRuntime(gateway);
    runtime.activeSources = runtime.visibleNotificationSources = ['nodeseek', 'linuxdo', 'yaohuo'];
    runtime.identityKeys = aggregateIdentities();
    runtime.identitySignature = 'nodeseek|linuxdo|yaohuo:nodeseek:1|linuxdo:2|yaohuo:3';
    const { navigation, tree } = createNotificationStack({ source: 'nodeseek' });
    const view = await renderWithQuery(tree(runtime));

    await waitFor(() => expect(view.getByTestId('notification-category-messages')).toBeTruthy());
    await waitFor(() => expect(navigation.getCurrentRoute()?.params).toEqual({ source: undefined }));
    expect(view.getByLabelText('将 NodeSeek 全部标记为已读')).toBeTruthy();
    await fireEvent.press(view.getByTestId('notification-category-messages'));
    expect(view.queryByTestId('notification-mark-all')).toBeNull();
    await waitFor(() =>
      expect(listPage).toHaveBeenLastCalledWith('nodeseek', expect.objectContaining({ categoryId: 'messages' }))
    );
    const callsBeforeReselecting = listPage.mock.calls.length;
    await pressTestIds(view, 'notification-source-nodeseek', 'notification-category-messages');
    expect(view.getByTestId('notification-category-messages').props.accessibilityState.selected).toBe(true);
    expect(listPage).toHaveBeenCalledTimes(callsBeforeReselecting);
    await fireEvent.press(view.getByTestId('notification-source-linuxdo'));
    await waitFor(() => expect(view.getByTestId('notification-category-replies')).toBeTruthy());
    expect(listPage).toHaveBeenLastCalledWith('linuxdo', expect.objectContaining({ categoryId: 'recent' }));
    expect(view.getByLabelText('将 linux.do 全部标记为已读')).toBeTruthy();
    await fireEvent.press(view.getByTestId('notification-category-replies'));
    expect(view.queryByTestId('notification-mark-all')).toBeNull();

    await act(async () => navigation.navigate('notifications', { source: 'nodeseek' }));
    await waitFor(() => expect(view.getByTestId('notification-category-messages')).toBeTruthy());
    await waitFor(() => expect(navigation.getCurrentRoute()?.params).toEqual({ source: undefined }));
    expect(view.getByTestId('notification-source-nodeseek').props.accessibilityState.selected).toBe(true);
    await fireEvent.press(view.getByTestId('notification-source-linuxdo'));
    await waitFor(() => expect(view.getByTestId('notification-category-replies')).toBeTruthy());

    await act(async () => navigation.navigate('notifications', { source: 'nodeseek' }));
    await waitFor(() => expect(view.getByTestId('notification-category-messages')).toBeTruthy());
    await waitFor(() => expect(navigation.getCurrentRoute()?.params).toEqual({ source: undefined }));
    expect(view.getByTestId('notification-source-nodeseek').props.accessibilityState.selected).toBe(true);
    await fireEvent.press(view.getByTestId('notification-source-all'));
    expect(view.queryByTestId('notification-mark-all')).toBeNull();
    await fireEvent.press(view.getByTestId('notification-source-yaohuo'));
    await view.findByTestId('notification-category-recent');
    expect(view.queryByTestId('notification-mark-all')).toBeNull();
  });

  it.each(['ordinary', 'challenge'] as const)(
    'reports a mark-all %s failure while snapshot reconciliation is pending',
    async (kind) => {
      const pending = Promise.withResolvers<void>();
      const error = Object.assign(
        new Error('mark failed'),
        kind === 'challenge' ? { source: 'linuxdo', reason: 'cloudflare' } : {}
      );
      const gateway = notificationGateway({
        getCategories: jest.fn(async () => [{ id: 'all', label: '全部消息' }]),
        listPage: jest.fn(async () => completeNotificationPage()),
        markAllRead: jest.fn(async () => {
          throw error;
        })
      });
      const runtime = routeRuntime(gateway);
      runtime.activeSources = ['linuxdo'];
      runtime.identityKeys = { linuxdo: 'linuxdo:fixture' };
      runtime.refreshSnapshots = jest.fn(async (target) => {
        if (target) await pending.promise;
        return [];
      });
      const alert = confirmMarkAll();
      const view = await renderSourceNotifications(runtime, 'linuxdo');
      try {
        await waitFor(() => expect(view.getByTestId('notification-mark-all')).toBeTruthy());
        await fireEvent.press(view.getByTestId('notification-mark-all'));
        await waitFor(() =>
          expect(runtime.refreshSnapshots).toHaveBeenCalledWith(expect.objectContaining({ source: 'linuxdo' }))
        );
        expect(kind === 'challenge' ? runtime.openAccountSurface : runtime.notify).toHaveBeenCalled();
        expect(view.getByTestId('notification-mark-all').props.accessibilityState.busy).toBe(false);
      } finally {
        await act(async () => pending.resolve());
        alert.mockRestore();
      }
    }
  );

  const markAllChanges = ['source', 'category', 'unread', 'focus', 'background'] as const;

  async function changeMarkAllScope(
    scope: (typeof markAllChanges)[number] | 'navigation dispatch',
    view: InboxView,
    navigation: ReturnType<typeof createNavigationContainerRef<FocusTestStackParamList>>,
    onDispatch?: () => void
  ) {
    if (scope === 'source') {
      await pressTestIds(view, 'notification-source-all', 'notification-source-nodeseek');
    } else if (scope === 'category') {
      await pressTestIds(view, 'notification-category-replies', 'notification-category-all');
    } else if (scope === 'unread') {
      await fireEvent(view.getByLabelText('只看未读'), 'valueChange', true);
    } else if (scope === 'background') {
      await act(async () => focusManager.setFocused(false));
      await act(async () => focusManager.setFocused(true));
    } else {
      await act(async () => {
        navigation.navigate('Other');
        if (scope === 'navigation dispatch') onDispatch?.();
      });
      await act(async () => navigation.goBack());
    }
  }

  it.each([...markAllChanges, 'navigation dispatch'] as const)(
    'does not send from a mark-all confirmation opened before a change of %s',
    async (scope) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

      const posts = jest.fn(async () => jsonTextResponse({ success: true }));
      const gateway = markAllGateway(posts);
      const runtime = routeRuntime(gateway);
      const markAll = jest.spyOn(gateway, 'markAllRead');
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      let confirm: DialogButton['onPress'];
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
        confirm = buttons?.find((button) => button.text === '确认')?.onPress;
      });
      const view = await renderFocusableNotifications(runtime, navigation, { initialParams: { source: 'nodeseek' } });
      try {
        await waitFor(() => expect(view.getByText('全部已读')).toBeTruthy());
        const queuedMarkAll = mockListNavigationProps.markAll!.onPress;
        await fireEvent.press(view.getByText('全部已读'));
        expect(confirm).toBeDefined();
        const previousConfirm = confirm!;
        await changeMarkAllScope(scope, view, navigation, previousConfirm);
        await act(async () => previousConfirm());
        expectNoCalls({ markAll, posts });
        await act(async () => queuedMarkAll());
        expect(alert).toHaveBeenCalledTimes(1);
        await fireEvent.press(view.getByText('全部已读'));
        expect(alert.mock.calls.at(-1)?.[1]).toContain('NodeSeek');
        await act(async () => confirm?.());
        await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('已按原站状态标记全部已读'));
        expect(markAll).toHaveBeenCalledTimes(1);
        expect(posts).toHaveBeenCalledTimes(3);
      } finally {
        focusManager.setFocused(true);
        markAll.mockRestore();
        alert.mockRestore();
      }
    }
  );

  function nodeSeekListFixture() {
    appQueryClient.clear();
    const markAllRead = jest.fn(async () => ({ confirmed: true }));
    const runtime = routeRuntime(
      notificationGateway({
        getCategories: async () => [{ id: 'all', label: '全部消息' }],
        listPage: async () => completeNotificationPage([notification]),
        markAllRead
      })
    );
    const navigate = jest.fn();
    const tree = (value = runtime) => (
      <NotificationRouteRuntimeProvider value={value}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate, setParams: jest.fn(), isFocused: () => true } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
          />
        </NavigationContainer>
        <AppDialogHost />
      </NotificationRouteRuntimeProvider>
    );
    return { runtime, tree, navigate, markAllRead };
  }

  it.each(['session', 'background and resume', 'unmount'] as const)(
    'rejects queued notification actions after %s',
    async (change) => {
      const { runtime, tree, navigate } = nodeSeekListFixture();
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const view = await renderWithQuery(tree(runtime));
      try {
        await waitFor(() => expect(view.getByText('全部已读')).toBeTruthy());
        const previous = mockListNavigationProps;
        if (change === 'session') {
          await view.rerender(tree({ ...runtime, sessionEpochs: { ...runtime.sessionEpochs, nodeseek: 1 } }));
        } else if (change === 'background and resume') {
          await act(async () => focusManager.setFocused(false));
          await act(async () => focusManager.setFocused(true));
        } else {
          await view.unmount();
        }
        await act(async () => {
          previous.markAll!.onPress();
          previous.onItemPress(notification);
          previous.onLoginSource('nodeseek');
        });
        expectNoCalls({ alert, navigate, openAccountSurface: runtime.openAccountSurface });
        if (change !== 'unmount') {
          await act(async () => mockListNavigationProps.onItemPress(notification));
          expect(navigate).toHaveBeenCalledTimes(1);
        }
      } finally {
        alert.mockRestore();
        focusManager.setFocused(true);
        if (change !== 'unmount') await view.unmount();
      }
    }
  );

  it('reopens mark-all confirmation after Android dismiss without letting stale callbacks cancel or double-submit', async () => {
    const pendingPost = Promise.withResolvers<void>();
    const posts = jest.fn<Fetcher>(async (_url, init) => {
      if (init?.method?.toUpperCase() === 'POST') await pendingPost.promise;
      return jsonTextResponse({ success: true, data: [] });
    });
    const gateway = markAllGateway(posts);
    const markAllSpy = jest.spyOn(gateway, 'markAllRead');
    const runtime = routeRuntime(gateway);
    const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
    const view = await renderSourceNotifications(runtime, 'nodeseek');
    try {
      await waitFor(() => expect(view.getByText('全部已读')).toBeTruthy());
      posts.mockClear();

      // Open dialog #1 and simulate Android replacing/dismissing it via onDismiss.
      await fireEvent.press(view.getByText('全部已读'));
      expect(alert).toHaveBeenCalledTimes(1);
      const firstButtons = alert.mock.calls[0]?.[2];
      const firstOptions = alert.mock.calls[0]?.[3];
      expect(firstOptions?.onDismiss).toBeDefined();
      await act(async () => {
        firstOptions?.onDismiss?.();
      });
      expect(markAllSpy).not.toHaveBeenCalled();

      // Immediately reopenable on the same page; cancel writes 0 times.
      await fireEvent.press(view.getByText('全部已读'));
      expect(alert).toHaveBeenCalledTimes(2);
      const secondCancel = alert.mock.calls[1]?.[2]?.find((button) => button.text === '取消')?.onPress;
      await act(async () => {
        secondCancel?.();
      });
      expect(markAllSpy).not.toHaveBeenCalled();

      // Reopen dialog #3; stale callbacks from dialog #1 must not close dialog #3 or write.
      await fireEvent.press(view.getByText('全部已读'));
      expect(alert).toHaveBeenCalledTimes(3);
      await act(async () => {
        firstOptions?.onDismiss?.();
        firstButtons?.find((button) => button.text === '取消')?.onPress?.();
        firstButtons?.find((button) => button.text === '确认')?.onPress?.();
      });
      expect(markAllSpy).not.toHaveBeenCalled();

      // Confirm dialog #3; trailing Android onDismiss during submission must not abort it.
      const thirdConfirm = alert.mock.calls[2]?.[2]?.find((button) => button.text === '确认')?.onPress;
      const thirdDismiss = alert.mock.calls[2]?.[3]?.onDismiss;
      await act(async () => {
        thirdConfirm?.();
        thirdDismiss?.();
        thirdConfirm?.();
      });
      expect(markAllSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(posts).toHaveBeenCalledTimes(1));
      await act(async () => pendingPost.resolve());
      await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('已按原站状态标记全部已读'));
      expect(markAllSpy).toHaveBeenCalledTimes(1);
      expect(posts).toHaveBeenCalledTimes(3);
    } finally {
      pendingPost.resolve();
      alert.mockRestore();
    }
  });

  it.each(['source', 'background'] as const)(
    'releases mark-all busy on a change of %s and ignores the old settlement',
    async (scope) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

      const pending = Promise.withResolvers<NotificationMarkResult>();
      const nextPending = Promise.withResolvers<NotificationMarkResult>();
      const markAllRead = jest
        .fn<NotificationRouteRuntimeValue['gateway']['markAllRead']>()
        .mockReturnValueOnce(pending.promise)
        .mockReturnValue(nextPending.promise);
      const gateway = notificationGateway({
        getCategories: jest.fn(async () => [
          { id: 'all', label: '全部消息' },
          { id: 'replies', label: '回复' }
        ]),
        listPage: jest.fn(async () => completeNotificationPage([notification])),
        listAllPage: jest.fn(async () => ({
          qualities: {},
          items: [notification],
          errors: {},
          nextCursors: {},
          hasMore: false
        })),
        markAllRead
      });
      const runtime = routeRuntime(gateway);
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
        const confirm = buttons?.find((button) => button.text === '确认')?.onPress;
        confirm?.();
        confirm?.();
      });
      const view = await renderFocusableNotifications(runtime, navigation, { initialParams: { source: 'nodeseek' } });
      try {
        await waitFor(() => expect(view.getByText('全部已读')).toBeTruthy());
        await fireEvent.press(view.getByText('全部已读'));
        await waitFor(() => expect(view.getByTestId('notification-mark-all').props.accessibilityState.busy).toBe(true));
        expect(markAllRead).toHaveBeenCalledTimes(1);
        const { signal } = markAllRead.mock.calls[0][1];
        expect(signal.aborted).toBe(false);
        await changeMarkAllScope(scope, view, navigation);
        expect(signal.aborted).toBe(true);
        await waitFor(() => expect(view.getByText('全部已读')).toBeTruthy());
        await fireEvent.press(view.getByText('全部已读'));
        await waitFor(() => expect(markAllRead).toHaveBeenCalledTimes(2));
        await act(async () => pending.resolve({ confirmed: true }));
        expect(runtime.notify).not.toHaveBeenCalled();
        expect(view.getByTestId('notification-mark-all').props.accessibilityState.busy).toBe(true);
        await act(async () => nextPending.resolve({ confirmed: true }));
        await waitFor(() =>
          expect(view.getByTestId('notification-mark-all').props.accessibilityState.busy).toBe(false)
        );
        expect(runtime.notify).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => {
          pending.resolve({ confirmed: true });
          nextPending.resolve({ confirmed: true });
        });
        focusManager.setFocused(true);
        alert.mockRestore();
      }
    }
  );

  it.each([
    ['all', 'none'],
    ['nodeseek', 'background'],
    ['all', 'manual']
  ] as const)(
    'keeps refresh and repeated end callbacks from racing for %s with refresh kind %s',
    async (source, refreshKind) => {
      const refreshStarted = Promise.withResolvers<void>();
      const refreshPage = Promise.withResolvers<NotificationPage>();
      const next = Promise.withResolvers<NotificationPage>();
      const nextStarted = Promise.withResolvers<void>();
      const signals: (AbortSignal | undefined)[] = [];
      const nextItem = { ...notification, id: 'reply:next-page', title: '下一页消息' };
      const firstPage: NotificationPage = completeNotificationPage([notification], 'next');
      const listPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor, signal }) => {
        signals.push(signal);
        if (!cursor) {
          if (refreshKind !== 'none' && signals.length > 1) {
            refreshStarted.resolve();
            return refreshPage.promise;
          }
          return firstPage;
        }
        nextStarted.resolve();
        return next.promise;
      });
      const gateway = repliesGateway(listPage);
      const view = await renderNotifications(routeRuntime(gateway), source);
      await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
      const reachEnd = view.getByTestId('notification-list-end').props.onPress;
      const expectedCursors = refreshKind !== 'none' ? [undefined, undefined, 'next'] : [undefined, 'next'];
      try {
        await act(async () => {
          if (refreshKind === 'manual') {
            view.getByTestId('notification-list-refresh').props.onPress();
            await refreshStarted.promise;
          } else if (refreshKind === 'background') {
            void appQueryClient.refetchQueries({
              queryKey: newAccountListKey(source),
              exact: true
            });
            await refreshStarted.promise;
          }
          if (refreshKind === 'manual') {
            reachEnd();
            reachEnd();
            expect(signals[1]?.aborted).toBe(false);
            expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual([undefined, undefined]);
            refreshPage.resolve(firstPage);
          }
        });
        if (refreshKind === 'manual') {
          await waitFor(() =>
            expect(appQueryClient.getQueryState(newAccountListKey(source))?.fetchStatus).toBe('idle')
          );
        }
        await act(async () => {
          reachEnd();
          await nextStarted.promise;
          expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual(expectedCursors);
          // A second native callback can arrive before React commits fetchingMore.
          reachEnd();
          next.resolve(completeNotificationPage([nextItem]));
        });
        await waitFor(() => expect(view.getByText('下一页消息')).toBeTruthy());
        expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual(expectedCursors);
        expect(signals.at(-1)?.aborted).toBe(false);
        if (refreshKind !== 'none') {
          expect(signals[1]?.aborted).toBe(refreshKind === 'background');
          await act(async () => refreshPage.resolve(firstPage));
          expect(view.getByText('下一页消息')).toBeTruthy();
        }
        expect(view.getAllByText('旧账号消息')).toHaveLength(1);
        expect(view.getAllByText('下一页消息')).toHaveLength(1);
      } finally {
        await act(async () => {
          refreshPage.resolve(firstPage);
          next.resolve(completeNotificationPage([nextItem]));
        });
      }
    }
  );

  it.each(['all', 'nodeseek'] as const)(
    'waits for the visible %s page to commit before a repeated end callback advances again',
    async (source) => {
      const secondItem = { ...notification, id: 'reply:second', title: '第二页消息' };
      const thirdItem = { ...notification, id: 'reply:third', title: '第三页消息' };
      const updated = { ...notification, title: '跨页更新的消息' };
      const listPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => ({
        quality: 'complete',
        items: cursor === 'next' ? [secondItem] : cursor === 'last' ? [updated, thirdItem] : [notification],
        cursor: cursor === 'next' ? 'last' : cursor === 'last' ? null : 'next',
        hasMore: cursor !== 'last'
      }));
      const gateway = repliesGateway(listPage);
      const queryKey = newAccountListKey(source);
      const view = await renderNotifications(routeRuntime(gateway), source);
      const notifications: (() => void)[] = [];
      const secondCached = Promise.withResolvers<void>();
      const unsubscribe = appQueryClient.getQueryCache().subscribe(() => {
        if (appQueryClient.getQueryData<{ pages: unknown[] }>(queryKey)?.pages.length === 2) secondCached.resolve();
      });
      try {
        await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
        const reachEnd = view.getByTestId('notification-list-end').props.onPress;
        notifyManager.setScheduler((callback) => notifications.push(callback));
        await act(async () => {
          reachEnd();
          await secondCached.promise;
          // The native list still displays page one while Query observer notifications wait.
          reachEnd();
        });
        expect(view.queryByText('第二页消息')).toBeNull();
        expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual([undefined, 'next']);
        notifyManager.setScheduler(defaultScheduler);
        await act(async () => notifications.splice(0).forEach((notify) => notify()));
        await waitFor(() => expect(view.getByText('第二页消息')).toBeTruthy());
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await waitFor(() => expect(view.getByText('第三页消息')).toBeTruthy());
        expect(view.getByText(updated.title)).toBeTruthy();
        expect(view.queryByText(notification.title)).toBeNull();
        expect(view.getByText(secondItem.title)).toBeTruthy();
        expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual([undefined, 'next', 'last']);
      } finally {
        unsubscribe();
        notifyManager.setScheduler(defaultScheduler);
        await act(async () => {
          notifications.splice(0).forEach((notify) => notify());
          await appQueryClient.cancelQueries();
        });
      }
    }
  );

  it.each(['all', 'nodeseek'] as const)(
    'polls one page in %s but leaves loaded history to explicit refresh',
    async (source) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

      focusManager.setFocused(true);
      const listPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => ({
        quality: 'complete',
        items: [{ ...notification, id: cursor ? 'history' : 'recent', title: cursor ? '历史消息' : '最新消息' }],
        cursor: cursor ? null : 'next',
        hasMore: !cursor
      }));
      const gateway = allMessagesGateway(listPage);
      const view = await renderNotifications(routeRuntime(gateway), source);
      try {
        await waitFor(() => expect(view.getByText('最新消息')).toBeTruthy());
        expect(listPage).toHaveBeenCalledTimes(1);
        await act(async () => jest.advanceTimersByTimeAsync(60_001));
        expect(listPage).toHaveBeenCalledTimes(2);
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await waitFor(() => expect(view.getByText('历史消息')).toBeTruthy());
        expect(listPage).toHaveBeenCalledTimes(3);
        await act(async () => jest.advanceTimersByTimeAsync(120_001));
        expect(listPage).toHaveBeenCalledTimes(3);
        await fireEvent.press(view.getByTestId('notification-list-refresh'));
        await waitFor(() => expect(listPage).toHaveBeenCalledTimes(5));
        expectTexts(view, '最新消息', '历史消息');
      } finally {
        await view.unmount();
        appQueryClient.clear();
        jest.useRealTimers();
        focusManager.setFocused(true);
      }
    }
  );

  it.each(['all', 'nodeseek'] as const)(
    'stops a historical cursor cycle in %s and retries the failed page while other sources continue',
    async (source) => {
      let retrySucceeded = false;
      let pageReads = 0;
      const listPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
        pageReads += 1;
        const next = !cursor ? 'A' : cursor === 'A' ? 'B' : cursor === 'B' ? (retrySucceeded ? 'C' : 'A') : null;
        return {
          quality: 'complete',
          items: source === 'all' || retrySucceeded ? [{ ...notification, id: cursor || 'first' }] : [],
          // Stop a broken implementation's empty-page loop so the failure stays bounded.
          cursor: pageReads > 3 && !retrySucceeded ? null : next,
          hasMore: Boolean(next) && (pageReads <= 3 || retrySucceeded)
        };
      });
      const otherListPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => ({
        quality: 'complete',
        items: [],
        cursor: !cursor ? 'L1' : cursor === 'L1' ? 'L2' : cursor === 'L2' ? 'L3' : null,
        hasMore: cursor !== 'L3'
      }));
      const gateway = authorizedNotificationGateway({
        adapters: {
          ...notificationAdapters,
          nodeseek: {
            ...notificationAdapters.nodeseek,
            getCategories: async () => [{ id: 'all', label: '全部' }],
            listPage
          },
          linuxdo: { ...notificationAdapters.linuxdo, listPage: otherListPage }
        },
        readAccess: (candidate) => ({
          fetcher: unexpectedFetch,
          identityKey: `${candidate}:new-account`,
          userId: 'new-account'
        })
      });
      const runtime: NotificationRouteRuntimeValue = {
        ...routeRuntime(gateway),
        activeSources: source === 'all' ? ['nodeseek', 'linuxdo'] : ['nodeseek'],
        identityKeys: { nodeseek: 'nodeseek:new-account', linuxdo: 'linuxdo:new-account' },
        identitySignature: source === 'all' ? 'linuxdo:new-account|nodeseek:new-account' : 'nodeseek:new-account'
      };
      const view = await renderNotifications(runtime, source);
      if (source === 'all') {
        await waitFor(() => expect(view.getAllByText('旧账号消息')).toHaveLength(1));
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await waitFor(() => expect(view.getAllByText('旧账号消息')).toHaveLength(2));
        await fireEvent.press(view.getByTestId('notification-list-end'));
      }
      await waitFor(() => expect(view.getByRole('button', { name: '重试 NodeSeek' })).toBeTruthy());
      expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual([undefined, 'A', 'B']);
      if (source === 'all') {
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await waitFor(() => expect(otherListPage).toHaveBeenCalledTimes(4));
        expect(listPage).toHaveBeenCalledTimes(3);
      }
      retrySucceeded = true;
      await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
      await waitFor(() => expect(view.queryByRole('button', { name: '重试 NodeSeek' })).toBeNull());
      expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual([undefined, 'A', 'B', 'B']);
      await fireEvent.press(view.getByTestId('notification-list-end'));
      await waitFor(() => expect(listPage).toHaveBeenCalledTimes(5));
      expect(listPage.mock.calls.at(-1)?.[0].cursor).toBe('C');
      expect(otherListPage).toHaveBeenCalledTimes(source === 'all' ? 4 : 0);
    }
  );

  it.each([{ cursors: ['30'] }, { cursors: ['30', '60', '90'] }])(
    'follows empty category pages through $cursors and waits for a tap after the third page',
    async ({ cursors }) => {
      const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>();
      const third = cursors.length === 3 ? Promise.withResolvers<NotificationPage>() : undefined;
      for (const cursor of cursors.slice(0, 2)) listPage.mockResolvedValueOnce(completeNotificationPage([], cursor));
      if (third) listPage.mockReturnValueOnce(third.promise);
      listPage.mockResolvedValue(completeNotificationPage([notification]));
      const gateway = notificationGateway({
        getCategories: async () => [{ id: 'replies', label: '回复' }],
        listPage
      });
      const view = await renderSourceNotifications(routeRuntime(gateway), 'nodeseek');
      if (third) {
        const label = { name: '继续加载消息' };
        await waitFor(() => {
          expect(listPage).toHaveBeenCalledTimes(3);
          expect(view.getByRole('button', label)).toBeDisabled();
        });
        await actResolveAndWait(third, () => third.promise, completeNotificationPage([], cursors[2]));
        const more = await view.findByRole('button', { ...label, disabled: false });
        expect(view.getByText('当前页没有匹配消息')).toBeVisible();
        expect(listPage).toHaveBeenCalledTimes(3);
        await fireEvent.press(more);
      }
      expect(await view.findByText('旧账号消息')).toBeVisible();
      expect(listPage.mock.calls.map(([source, options]) => [source, options?.cursor])).toEqual(
        [undefined, ...cursors].map((cursor) => ['nodeseek', cursor])
      );
    }
  );

  it('resumes the first notification list read after App background canceled it', async () => {
    focusManager.setFocused(true);
    const pending = Promise.withResolvers<NotificationPage>();
    const page: NotificationPage = completeNotificationPage([notification]);
    const listPage = jest
      .fn<NotificationAdapter['listPage']>(async () => page)
      .mockImplementationOnce(() => pending.promise);
    const gateway = authorizedNotificationGateway({
      adapters: { ...notificationAdapters, nodeseek: { ...notificationAdapters.nodeseek, listPage } },
      readAccess: () => ({ fetcher: unexpectedFetch, identityKey: 'nodeseek:new-account', userId: 'new-account' })
    });
    const view = await renderNotifications(routeRuntime(gateway));
    try {
      await waitFor(() => expect(listPage).toHaveBeenCalledTimes(1));
      await act(async () => focusManager.setFocused(false));
      expect(listPage.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(listPage).toHaveBeenCalledTimes(1);
      await act(async () => focusManager.setFocused(true));
      await view.findByText('旧账号消息');
      expect(listPage).toHaveBeenCalledTimes(2);
    } finally {
      await view.unmount();
      await act(async () => pending.resolve(page));
      appQueryClient.clear();
      focusManager.setFocused(true);
    }
  });

  it('cancels pending linux.do category discovery and its account recovery when the App goes to the background', async () => {
    focusManager.setFocused(true);
    const pending = Promise.withResolvers<Response>();
    const fetcher = jest.fn<Fetcher>(async () => new Response('{}')).mockImplementationOnce(() => pending.promise);
    const requestAccountRecheck = jest.fn(async () => true);
    const gateway = authorizedNotificationGateway({
      adapters: {
        ...notificationAdapters,
        linuxdo: {
          ...notificationAdapters.linuxdo,
          listPage: async () => completeNotificationPage()
        }
      },
      readAccess: () => ({ identityKey: 'linuxdo:42', userId: '42', username: 'test-user', fetcher }),
      requestAccountRecheck
    });
    const runtime = routeRuntime(gateway);
    runtime.activeSources = ['linuxdo'];
    runtime.identityKeys = { linuxdo: 'linuxdo:42' };
    const view = await renderNotifications(runtime, 'linuxdo');
    try {
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(String(fetcher.mock.calls[0]?.[0])).toContain('/site.json');
      const signal = fetcher.mock.calls[0]?.[1]?.signal;
      await act(async () => focusManager.setFocused(false));
      expect(signal?.aborted).toBe(true);
      await act(async () => pending.resolve(new Response('{}', { status: 401 })));
      expect(requestAccountRecheck).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(1);

      await act(async () => focusManager.setFocused(true));
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    } finally {
      await view.unmount();
      await act(async () => pending.resolve(new Response('{}')));
      appQueryClient.clear();
      focusManager.setFocused(true);
    }
  });

  it.each(['notification-list-end', 'notification-list-refresh'])(
    'ignores a queued %s when another source takes over the list',
    async (testId) => {
      const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () =>
        completeNotificationPage([notification], 'next')
      );
      const gateway = notificationGateway({
        getCategories: jest.fn(async () => [{ id: 'all', label: '全部' }]),
        listAllPage: jest.fn(async () => ({
          qualities: {},
          items: [notification],
          pages: {},
          errors: {},
          nextCursors: { nodeseek: 'old' },
          hasMore: true
        })),
        listPage
      });
      const view = await renderNotifications(routeRuntime(gateway));
      await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
      const oldEvent = view.getByTestId(testId).props.onPress;
      expect(oldEvent).toBeDefined();
      await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
      await waitFor(() => expect(listPage).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
      expect(gateway.listAllPage).toHaveBeenCalledTimes(1);
      await act(async () => oldEvent());
      expect(gateway.listAllPage).toHaveBeenCalledTimes(1);
      expect(listPage).toHaveBeenCalledTimes(1);
      await fireEvent.press(view.getByTestId(testId));
      await waitFor(() => expect(listPage).toHaveBeenCalledTimes(2));
      expect(gateway.listAllPage).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['source', 'focus'])('rejects a site retry queued before a change of %s', async (change) => {
    const gateway = notificationGateway({
      getCategories: jest.fn(async () => [{ id: 'all', label: '全部' }]),
      listAllPage: jest.fn(async () => ({
        qualities: {},
        items: [notification],
        pages: {},
        errors: { nodeseek: sourceErrorFromUnknown('nodeseek', new Error('暂时无法读取')) },
        nextCursors: {},
        hasMore: false
      })),
      listPage: jest.fn(async () => completeNotificationPage([notification]))
    });
    const runtime = routeRuntime(gateway);
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await renderFocusableNotifications(runtime, navigation);
    await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
    const queuedRetry = mockListNavigationProps.onRetrySource;
    if (change === 'source') await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
    else await act(async () => navigation.navigate('Other'));
    await act(async () => queuedRetry('nodeseek'));
    expect(runtime.reconcileAccountStatus).not.toHaveBeenCalled();
  });

  it('stops its account retry sequence when the first check completes after leaving messages', async () => {
    const runtime = routeRuntime();
    runtime.activeSources = [];
    runtime.visibleNotificationSources = ['nodeseek', 'linuxdo'];
    runtime.sessions.nodeseek = { ...runtime.sessions.nodeseek, identityTrust: 'unknown' };
    runtime.sessions.linuxdo = { ...runtime.sessions.linuxdo, identityTrust: 'unknown' };
    const first = Promise.withResolvers<AccountReconcileResult>();
    jest
      .mocked(runtime.reconcileAccountStatus)
      .mockResolvedValue({ status: 'stale' })
      .mockReturnValueOnce(first.promise);
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await renderFocusableNotifications(runtime, navigation);
    try {
      await fireEvent.press(view.getByText('重试账号核对'));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
      await act(async () => navigation.navigate('Other'));
      await act(async () => first.resolve({ status: 'stale' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
    } finally {
      first.resolve({ status: 'stale' });
    }
  });

  it.each(['storage', 'source'] as const)(
    'does not continue empty pages or late refresh callbacks while %s access is unavailable',
    async (blockedBy) => {
      const pending = Promise.withResolvers<NotificationPage>();
      const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () => pending.promise);
      const gateway = notificationGateway({
        getCategories: jest.fn(async () => [{ id: 'replies', label: '回复' }]),
        listPage
      });
      const runtime = routeRuntime(gateway);
      const tree = (value = runtime) => notificationsTree(value, 'nodeseek');
      const view = await renderWithQuery(tree());
      try {
        await waitFor(() => expect(listPage).toHaveBeenCalledTimes(1));
        const lateRefresh = view.getByTestId('notification-list-refresh').props.onPress;
        await view.rerender(
          tree({ ...runtime, ...(blockedBy === 'storage' ? { ready: false } : { activeSources: [] }) })
        );
        await act(async () => pending.resolve(completeNotificationPage([], 'next')));
        await act(async () => {
          lateRefresh();
        });
        expect(listPage).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => pending.resolve(completeNotificationPage()));
      }
    }
  );

  it.each([true, false])(
    'keeps an unknown account distinct from a guest when another site is readable: %s',
    async (readable) => {
      const listAllPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listAllPage']>(async () => ({
        items: [notification],
        errors: {},
        qualities: {},
        nextCursors: { nodeseek: null },
        hasMore: false
      }));
      const gateway = notificationGateway({ listAllPage });
      const runtime = routeRuntime(gateway);
      const states = createSiteSessionStates();
      for (const site of ['nodeseek', 'linuxdo'] as const) {
        states[site] = {
          ...states[site],
          status: 'logged-in',
          currentUser: { ...testAccountUser(site), id: 'new-account' }
        };
      }
      runtime.sessions = projectTestAccountSessions(states);
      runtime.sessions.linuxdo.identityTrust = 'unknown';
      if (!readable) {
        runtime.activeSources = [];
        runtime.visibleNotificationSources = ['linuxdo', 'yaohuo'];
      }
      const view = await renderNotifications(runtime);
      if (readable) {
        expect(await view.findByText(notification.title)).toBeTruthy();
        expect(listAllPage).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }));
      } else expect(listAllPage).not.toHaveBeenCalled();
      expect(view.queryByRole('button', { name: '去登录 linux.do' })).toBeNull();
      await fireEvent.press(view.getByRole('button', { name: '重试账号核对 linux.do' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledWith('linuxdo');
      expectNoCalls({ openAccountSurface: runtime.openAccountSurface, listPage: gateway.listPage });
      await fireEvent.press(view.getByRole('button', { name: '去登录 妖火' }));
      expect(runtime.openAccountSurface).toHaveBeenCalledWith('yaohuo', '请登录并确认账号身份。');
    }
  );

  async function openUnknownInbox(
    gateway: ReturnType<typeof createNotificationGateway>,
    identities: Record<NotificationSource, string>,
    signature: string,
    onCheck: (candidate: NotificationSource, commit: (sources: NotificationSource[]) => Promise<void>) => Promise<void>
  ) {
    const listAllPageSpy = jest.spyOn(gateway, 'listAllPage');
    const listPageSpy = jest.spyOn(gateway, 'listPage');
    let runtime = unconfirmedAggregateRuntime(gateway, { ...identities }, signature);
    const sourcesCommitted = Promise.withResolvers<void>();
    const commitSources = async (sources: NotificationSource[]) => {
      runtime = confirmSources(runtime, sources);
      const { activeSources } = runtime;
      await view.rerender(notificationsTree(runtime));
      if (notificationSources.every((site) => activeSources.includes(site))) sourcesCommitted.resolve();
    };
    const reconcile = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(async (candidate) => {
      await onCheck(candidate, commitSources);
      return { status: 'same', session: createSiteSessionStates()[candidate] };
    });
    runtime.reconcileAccountStatus = reconcile;
    const view = await renderNotifications(runtime);
    return { view, listAllPageSpy, listPageSpy, reconcile, commitSources, sourcesCommitted };
  }

  it.each([
    'first-commits-first',
    'second-commits-during-check',
    'all-commit-together',
    'all-commit-after-checks'
  ] as const)(
    'loads every newly confirmed source across an all-source unknown retry when commits arrive as %s',
    async (mode) => {
      const identities = aggregateIdentities();
      const releaseAggregate = Promise.withResolvers<void>();
      let holdAggregate = true;
      const adapterCalls: NotificationSource[] = [];
      const makeAdapter = (source: NotificationSource): NotificationAdapter =>
        listAdapter({
          listPage: jest.fn(async () => {
            adapterCalls.push(source);
            if (holdAggregate) await releaseAggregate.promise;
            return singleNotificationPage(source, `${source}-1`, `${source} 本轮消息`, `${source}-2`);
          })
        });
      const gateway = aggregateGateway(identities, makeAdapter);
      const { view, listAllPageSpy, listPageSpy, reconcile, commitSources, sourcesCommitted } = await openUnknownInbox(
        gateway,
        identities,
        'nodeseek|linuxdo|yaohuo:nodeseek:1|linuxdo:2|yaohuo:3',
        async (candidate, commit) => {
          if (mode === 'all-commit-together') {
            await commit(['nodeseek', 'linuxdo', 'yaohuo']);
          } else if (mode === 'second-commits-during-check' && candidate === 'nodeseek') {
            await commit(['nodeseek']);
            await commit(['linuxdo']);
          } else if (mode !== 'all-commit-after-checks') {
            await commit([candidate]);
          }
        }
      );
      try {
        await fireEvent.press(view.getByText('重试账号核对'));
        if (mode === 'all-commit-after-checks') {
          await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(3));
          expect(listAllPageSpy).not.toHaveBeenCalled();
          await commitSources(['nodeseek', 'linuxdo', 'yaohuo']);
        }
        await sourcesCommitted.promise;
        await waitFor(() => expect(listAllPageSpy).toHaveBeenCalledTimes(1));
        if (mode === 'all-commit-together' || mode === 'all-commit-after-checks') {
          expect(listAllPageSpy).toHaveBeenCalledWith(
            expect.objectContaining({ sources: ['nodeseek', 'linuxdo', 'yaohuo'] })
          );
        } else {
          expect(listAllPageSpy).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }));
        }
        expect(listPageSpy).not.toHaveBeenCalled();

        holdAggregate = false;
        await act(async () => releaseAggregate.resolve());

        expect(await view.findByText('nodeseek 本轮消息')).toBeTruthy();
        expect(await view.findByText('linuxdo 本轮消息')).toBeTruthy();
        expect(await view.findByText('yaohuo 本轮消息')).toBeTruthy();

        expect(listAllPageSpy).toHaveBeenCalledTimes(1);
        if (mode === 'all-commit-together' || mode === 'all-commit-after-checks') {
          expect(listPageSpy).not.toHaveBeenCalled();
          expect(reconcile).toHaveBeenCalledTimes(mode === 'all-commit-together' ? 1 : 3);
        } else {
          expect(listPageSpy).toHaveBeenCalledTimes(2);
          expect(listPageSpy.mock.calls.map(([site]) => site).sort()).toEqual(['linuxdo', 'yaohuo']);
          expect(reconcile.mock.calls.map(([site]) => site)).toEqual(
            mode === 'second-commits-during-check' ? ['nodeseek', 'yaohuo'] : ['nodeseek', 'linuxdo', 'yaohuo']
          );
        }
        expect(adapterCalls.sort()).toEqual(['linuxdo', 'nodeseek', 'yaohuo']);
      } finally {
        holdAggregate = false;
        releaseAggregate.resolve();
      }
    }
  );

  it('retains loaded history pages and skips re-reading an empty site already covered by the aggregate retry', async () => {
    const identities = aggregateIdentities();
    const identitySignature = 'nodeseek|linuxdo|yaohuo:nodeseek:1|linuxdo:2|yaohuo:3';
    const listQueryKey = aggregateListKey(identitySignature);
    appQueryClient.setQueryData(listQueryKey, {
      pages: [
        {
          items: [
            { ...notification, source: 'nodeseek', id: 'old-ns-1', title: '旧缓存 NS-1' },
            { ...notification, source: 'linuxdo', id: 'old-ld-1', title: '旧缓存 LD-1' }
          ],
          errors: {},
          hasMore: true,
          nextPage: { allCursors: { nodeseek: 'ns-old-2', linuxdo: 'ld-old-2', yaohuo: 'yh-old-2' } }
        },
        {
          items: [{ ...notification, source: 'nodeseek', id: 'old-ns-2', title: '旧缓存 NS-2' }],
          errors: {},
          hasMore: true,
          nextPage: { allCursors: { nodeseek: 'ns-old-3', linuxdo: null, yaohuo: null } }
        }
      ],
      pageParams: [{}, { allCursors: { nodeseek: 'ns-old-2', linuxdo: 'ld-old-2', yaohuo: 'yh-old-2' } }]
    });

    const adapterReads: Record<NotificationSource, (string | null | undefined)[]> = {
      nodeseek: [],
      linuxdo: [],
      yaohuo: []
    };
    const gateway = authorizedNotificationGateway({
      adapters: {
        nodeseek: listAdapter({
          listPage: jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
            adapterReads.nodeseek.push(cursor);
            return cursor === 'ns-2'
              ? singleNotificationPage('nodeseek', 'ns-p2', 'NodeSeek 历史页', 'ns-3')
              : singleNotificationPage('nodeseek', 'ns-p1', 'NodeSeek 首页', 'ns-2');
          })
        }),
        linuxdo: listAdapter({
          listPage: jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
            adapterReads.linuxdo.push(cursor);
            return completeNotificationPage();
          })
        }),
        yaohuo: listAdapter({
          listPage: jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
            adapterReads.yaohuo.push(cursor);
            return singleNotificationPage('yaohuo', 'yh-p1', '妖火 补读消息', 'yh-2');
          })
        })
      },
      readAccess: aggregateAccess(identities)
    });
    const { view, listAllPageSpy, listPageSpy, sourcesCommitted } = await openUnknownInbox(
      gateway,
      identities,
      identitySignature,
      (candidate, commit) => commit(candidate === 'nodeseek' ? ['nodeseek', 'linuxdo'] : [candidate])
    );
    await fireEvent.press(view.getByText('重试账号核对'));
    await sourcesCommitted.promise;
    expect(await view.findByText('NodeSeek 首页')).toBeTruthy();
    expect(await view.findByText('NodeSeek 历史页')).toBeTruthy();
    expect(await view.findByText('妖火 补读消息')).toBeTruthy();
    expectNoTexts(view, '旧缓存 NS-1', '旧缓存 LD-1');

    expect(adapterReads.linuxdo).toEqual([undefined]);
    expect(adapterReads.nodeseek).toEqual([undefined, 'ns-2']);
    expect(adapterReads.yaohuo).toEqual([undefined]);
    expect(listAllPageSpy).toHaveBeenCalledTimes(2);
    expect(listPageSpy).toHaveBeenCalledTimes(1);
    expect(listPageSpy).toHaveBeenCalledWith('yaohuo', expect.objectContaining({ cursor: undefined }));

    const cached = appQueryClient.getQueryData<{
      pages: { nextPage: { allCursors?: Partial<Record<NotificationSource, string | null>> } }[];
    }>(listQueryKey);
    expect(cached?.pages).toHaveLength(2);
    expect(cached?.pages[0]?.nextPage.allCursors).toEqual({
      nodeseek: 'ns-2',
      linuxdo: null,
      yaohuo: 'yh-2'
    });
    expect(cached?.pages[1]?.nextPage.allCursors).toEqual({
      nodeseek: 'ns-3',
      linuxdo: null,
      yaohuo: 'yh-2'
    });
  });

  it.each([
    'blur',
    'account-switch',
    'filter-change',
    'filter-change with queued backfill',
    'filter-change during account check'
  ] as const)('discards stale all-source retry and backfill results after %s', async (change) => {
    let linuxdoIdentity = 'linuxdo:userA';
    let linuxdoEpoch = 0;
    const pendingLinuxdoA = Promise.withResolvers<NotificationPage>();
    const linuxdoCalls: string[] = [];
    const pendingFirstPage = Promise.withResolvers<void>();
    const pendingAccountCheck = Promise.withResolvers<void>();
    const queuedBackfill = change === 'filter-change with queued backfill';
    const holdAccountCheck = change === 'filter-change during account check';
    const gateway = createNotificationGateway({
      privateWriteAllowed: (source, id) => (source === 'linuxdo' ? id === linuxdoIdentity : true),
      onSessionExpired: () => undefined,
      requestAccountRecheck: () => undefined,
      adapters: {
        nodeseek: listAdapter({
          listPage: jest.fn(async () => {
            if (queuedBackfill) await pendingFirstPage.promise;
            return singleNotificationPage('nodeseek', 'ns-a', 'NodeSeek A 消息');
          })
        }),
        linuxdo: listAdapter({
          listPage: jest.fn(async ({ identityKey, unreadOnly }: Parameters<NotificationAdapter['listPage']>[0]) => {
            linuxdoCalls.push(identityKey);
            if (identityKey === 'linuxdo:userA') {
              if (!unreadOnly) return pendingLinuxdoA.promise;
              return singleNotificationPage('linuxdo', 'ld-current', '当前未读 linuxdo 消息');
            }
            return singleNotificationPage('linuxdo', 'ld-b', 'linuxdo B 新账号消息');
          })
        }),
        yaohuo: listAdapter({
          listPage: jest.fn(async () => singleNotificationPage('yaohuo', 'yh-a', '妖火 A 消息'))
        })
      },
      readAccess: (source) =>
        source === 'linuxdo'
          ? { fetcher: unexpectedFetch, identityKey: linuxdoIdentity, userId: linuxdoIdentity.split(':')[1]! }
          : { fetcher: unexpectedFetch, identityKey: `${source}:userA`, userId: 'userA' },
      requestSessionEpoch: (source) => (source === 'linuxdo' ? linuxdoEpoch : 0),
      privateAccessAllowed: (source, id) => (source === 'linuxdo' ? id === linuxdoIdentity : true),
      sourceAllowed: () => true
    });

    const oldSignature = 'nodeseek|linuxdo|yaohuo:nodeseek:userA|linuxdo:userA|yaohuo:userA';
    const oldQueryKey = aggregateListKey(oldSignature);
    let currentRuntime = unconfirmedAggregateRuntime(
      gateway,
      { nodeseek: 'nodeseek:userA', linuxdo: 'linuxdo:userA', yaohuo: 'yaohuo:userA' },
      oldSignature
    );

    const { navigation, tree } = createNotificationStack();

    const publishRuntime = React.createRef<(runtime: NotificationRouteRuntimeValue) => void>();
    const reconcile = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(async (candidate) => {
      if (candidate === 'yaohuo' && queuedBackfill) pendingFirstPage.resolve();
      if (candidate === 'linuxdo' && holdAccountCheck) await pendingAccountCheck.promise;
      currentRuntime = confirmSources(currentRuntime, [candidate]);
      publishRuntime.current?.(currentRuntime);
      return { status: 'same', session: createSiteSessionStates()[candidate] };
    });
    currentRuntime.reconcileAccountStatus = reconcile;

    const view = await renderWithQuery(
      <MutableNotificationRuntime initial={currentRuntime} publish={publishRuntime} tree={tree} />
    );
    try {
      await fireEvent.press(view.getByText('重试账号核对'));
      expect(await view.findByText('NodeSeek A 消息')).toBeTruthy();
      if (holdAccountCheck) {
        expect(reconcile.mock.calls.map(([site]) => site)).toEqual(['nodeseek', 'linuxdo']);
        expect(linuxdoCalls).toEqual([]);
      } else {
        await waitFor(() => expect(linuxdoCalls).toEqual(['linuxdo:userA']));
      }
      const issuedBeforeChange = reconcile.mock.calls.map(([site]) => site);
      if (queuedBackfill) expect(issuedBeforeChange).toEqual(['nodeseek', 'linuxdo', 'yaohuo']);

      if (change === 'blur') {
        await act(async () => navigation.navigate('Other'));
      } else if (change === 'account-switch') {
        linuxdoIdentity = 'linuxdo:userB';
        linuxdoEpoch = 1;
        const nextSignature = 'nodeseek|linuxdo|yaohuo:nodeseek:userA|linuxdo:userB|yaohuo:userA';
        currentRuntime = {
          ...currentRuntime,
          identityKeys: { ...currentRuntime.identityKeys, linuxdo: 'linuxdo:userB' },
          identitySignature: nextSignature,
          sessionEpochs: { ...currentRuntime.sessionEpochs, linuxdo: 1 }
        };
        await act(async () => publishRuntime.current?.(currentRuntime));
      } else {
        await fireEvent(view.getByTestId('notification-unread-switch'), 'valueChange', true);
      }

      await act(async () => {
        pendingAccountCheck.resolve();
        pendingLinuxdoA.resolve(singleNotificationPage('linuxdo', 'ld-stale', '过期 linuxdo A 消息', 'ld-stale-2'));
      });

      if (change === 'account-switch') {
        expect(await view.findByText('linuxdo B 新账号消息')).toBeVisible();
      } else {
        if (change === 'blur') {
          expect(view.getByText('其他页面')).toBeVisible();
        } else {
          expect(await view.findByText('当前未读 linuxdo 消息')).toBeVisible();
          const currentKey = forumQueryKeys.notificationList({
            source: 'all',
            categoryId: null,
            identityKey: oldSignature,
            unreadOnly: true
          });
          const currentCache = appQueryClient.getQueryData<{ pages: { items: ForumNotification[] }[] }>(currentKey);
          const currentIds = currentCache?.pages.flatMap((page) => page.items.map((item) => item.id));
          expect(currentIds).toContain('ld-current');
          expect(currentIds).not.toContain('ld-stale');
        }
        expect(reconcile.mock.calls.map(([site]) => site)).toEqual(issuedBeforeChange);
      }
      const oldCache = appQueryClient.getQueryData<{ pages: { items: ForumNotification[] }[] }>(oldQueryKey);
      const oldIds = oldCache?.pages.flatMap((page) => page.items.map((item) => item.id));
      if (change.startsWith('filter-change')) expect(oldIds).toContain('ns-a');
      expect(oldIds).not.toContain('ld-stale');
      expect(view.queryByText('过期 linuxdo A 消息')).toBeNull();
    } finally {
      pendingFirstPage.resolve();
      pendingAccountCheck.resolve();
      pendingLinuxdoA.resolve(completeNotificationPage());
    }
  });

  it('continues from the returned LinuxDo cursor after NodeSeek advances twice', async () => {
    const { view, cursors, finishBackfill, readRemaining } = await startLinuxDoBackfill('retry', async ({ cursor }) => {
      if (cursor === 'ns-2') return nodeSeekPage(2);
      if (cursor === 'ns-3') return nodeSeekPage(3);
      return nodeSeekPage(1);
    });
    await openNextPage(view, 'NodeSeek 第 2 页');
    await openNextPage(view, 'NodeSeek 第 3 页');
    expect(cursors).toEqual([undefined]);
    await finishBackfill();
    await readRemaining();
  });

  it('backfills a restored LinuxDo session without a retry tap and keeps the in-flight NodeSeek page', async () => {
    const page = Promise.withResolvers<NotificationPage>();
    const { view, finishBackfill, readRemaining } = await startLinuxDoBackfill('restore', async ({ cursor }) =>
      cursor === 'ns-2' ? page.promise : nodeSeekPage(1)
    );
    await fireEvent.press(view.getByTestId('notification-list-end'));
    await finishBackfill();
    await act(async () => page.resolve(singleNotificationPage('nodeseek', 'ns-2', 'NodeSeek 末页')));
    expect(await view.findByText('NodeSeek 末页')).toBeTruthy();
    await readRemaining();
  });

  // Both routes hold an older retry and a fresh read. The cursor and cache assertions
  // stay at the call site because an aggregate page has independent per-site cursors.
  it('keeps the refreshed inbox and its next cursor when an older single-site retry finishes late', async () => {
    const retry = Promise.withResolvers<NotificationPage>();
    const listPage = jest
      .fn<NotificationAdapter['listPage']>()
      .mockRejectedValueOnce(new Error('首页加载失败'))
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValueOnce(singleNotificationPage('linuxdo', 'fresh', '新刷新消息', '30'))
      .mockResolvedValueOnce(singleNotificationPage('linuxdo', 'next', '新刷新下一页消息'));
    const gateway = authorizedNotificationGateway({
      adapters: {
        ...notificationAdapters,
        linuxdo: {
          ...notificationAdapters.linuxdo,
          getCategories: async () => [{ id: 'all', label: '所有通知' }],
          listPage
        }
      },
      readAccess: () => ({ fetcher: unexpectedFetch, identityKey: 'linuxdo:7', userId: '7' })
    });
    const runtime = routeRuntime(gateway);
    runtime.visibleNotificationSources = ['linuxdo'];
    runtime.activeSources = ['linuxdo'];
    runtime.identityKeys = { linuxdo: 'linuxdo:7' };
    runtime.identitySignature = 'linuxdo:linuxdo:7';
    const view = await renderNotifications(runtime, 'linuxdo');

    await fireEvent.press(await view.findByRole('button', { name: '重试 linux.do' }));
    await waitFor(() => expect(listPage).toHaveBeenCalledTimes(2));
    await fireEvent.press(view.getByTestId('notification-list-refresh'));
    expect(await view.findByText('新刷新消息')).toBeTruthy();
    await act(async () => {
      retry.resolve(singleNotificationPage('linuxdo', 'old', '旧重试消息', '15'));
      await retry.promise;
    });
    expect(view.queryByText('旧重试消息')).toBeNull();
    expect(view.getByText('新刷新消息')).toBeTruthy();
    await openNextPage(view, '新刷新下一页消息');
    expect(listPage.mock.calls.at(-1)?.[0].cursor).toBe('30');
  });

  it.each([
    { retryNext: '54', continuedAt: '54', refreshPartial: false },
    { retryNext: '60', continuedAt: '90', refreshPartial: false },
    { retryNext: null, continuedAt: null, refreshPartial: false },
    { retryNext: '60', continuedAt: '90', refreshPartial: true }
  ])(
    'keeps successful refresh pages and repairs a failed source with retry cursor $retryNext (partial refresh: $refreshPartial)',
    async ({ retryNext, continuedAt, refreshPartial }) => {
      const identities = { linuxdo: 'linuxdo:42', yaohuo: 'yaohuo:43', nodeseek: 'nodeseek:44' };
      let phase: 'initial' | 'refresh' | 'partial' | 'complete' = 'initial';
      const linuxdo = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
        if (phase === 'initial') {
          if (!cursor) return titledPage('linuxdo', 'linuxdo 旧首页', '30');
          if (cursor === '30') return titledPage('linuxdo', 'linuxdo 旧第 2 页', '60');
          if (cursor === '60') return titledPage('linuxdo', 'linuxdo 旧第 3 页', '90');
        }
        if (phase === 'refresh' && !cursor) return titledPage('linuxdo', 'linuxdo 新首页', '24');
        if (phase === 'refresh' && cursor === '24' && refreshPartial)
          return titledPage('linuxdo', 'linuxdo 刷新部分有效消息', '54', 'partial');
        if (phase === 'partial' && cursor === '24')
          return titledPage('linuxdo', 'linuxdo 部分有效消息', '54', 'partial');
        if (phase === 'complete' && cursor === '24') return titledPage('linuxdo', 'linuxdo 恢复第 2 页', retryNext);
        if (phase === 'complete' && cursor === continuedAt) return titledPage('linuxdo', 'linuxdo 恢复续页', null);
        throw new Error('linuxdo 消息读取失败');
      });
      const yaohuo = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
        const index = Number(cursor || '1');
        const cycle = phase === 'initial' ? '初始' : '刷新';
        return titledPage('yaohuo', `妖火 ${cycle}第 ${index} 页`, index < 5 ? String(index + 1) : null);
      });
      const gateway = authorizedNotificationGateway({
        adapters: {
          ...notificationAdapters,
          linuxdo: { ...notificationAdapters.linuxdo, listPage: linuxdo },
          yaohuo: { ...notificationAdapters.yaohuo, listPage: yaohuo }
        },
        readAccess: aggregateAccess(identities)
      });
      const runtime = routeRuntime(gateway);
      runtime.visibleNotificationSources = runtime.activeSources = ['linuxdo', 'yaohuo'];
      runtime.identityKeys = identities;
      runtime.identitySignature = 'linuxdo:42|yaohuo:43';
      const view = await renderNotifications(runtime);
      await view.findByText('linuxdo 旧首页');
      await loadNextMessages(view, 'linuxdo 旧第 2 页', 'linuxdo 旧第 3 页');
      phase = 'refresh';
      await fireEvent.press(view.getByTestId('notification-list-refresh'));
      await view.findByText('妖火 刷新第 3 页');
      if (refreshPartial) {
        expectTexts(view, 'linuxdo 刷新部分有效消息', 'linuxdo 旧第 2 页', 'linuxdo 旧第 3 页');
      }
      await loadNextMessages(view, '妖火 刷新第 4 页');
      expect(linuxdo.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, '30', '60', undefined, '24']);

      phase = 'partial';
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      await view.findByText('linuxdo 部分有效消息');
      expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy();
      expectTexts(view, 'linuxdo 旧第 2 页', 'linuxdo 旧第 3 页');
      expect(linuxdo.mock.calls.at(-1)?.[0].cursor).toBe('24');

      phase = 'complete';
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      await view.findByText('linuxdo 恢复第 2 页');
      expect(view.getByText('linuxdo 新首页')).toBeTruthy();
      expectNoTexts(view, 'linuxdo 旧首页', 'linuxdo 部分有效消息', 'linuxdo 刷新部分有效消息');
      expect(Boolean(view.queryByText('linuxdo 旧第 3 页'))).toBe(retryNext === '60');
      expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull();
      await loadNextMessages(view, '妖火 刷新第 5 页');
      expect(linuxdo.mock.calls.map(([request]) => request.cursor)).toEqual([
        undefined,
        '30',
        '60',
        undefined,
        '24',
        '24',
        '24',
        ...(continuedAt ? [continuedAt] : [])
      ]);
    }
  );

  it.each(['failed head', 'retry settles first', 'refresh settles first', 'incompatible cursor'] as const)(
    'retains loaded history or a newer page retry when %s',
    async (scenario) => {
      const identities = aggregateIdentities();
      const firstRefresh = Promise.withResolvers<NotificationPage>();
      const sourceRetry = Promise.withResolvers<NotificationPage>();
      let refreshing = false;
      let failedRefreshHead = false;
      let initialLinuxDoSecondPage = true;
      let retrySignal: AbortSignal | undefined;
      const nodeSeek = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) =>
        cursor
          ? titledPage('nodeseek', refreshing ? 'NodeSeek 新历史' : 'NodeSeek 旧历史')
          : titledPage('nodeseek', refreshing ? 'NodeSeek 新首页' : 'NodeSeek 旧首页', refreshing ? null : 'ns:2')
      );
      const linuxDo = jest.fn(async ({ cursor, signal }: { cursor?: string | null; signal?: AbortSignal }) => {
        if (!cursor) {
          if (refreshing && scenario === 'failed head') {
            if (failedRefreshHead) return titledPage('linuxdo', 'linux.do 新重试首页', 'ld:2');
            failedRefreshHead = true;
            throw new Error('linux.do 首页连接失败');
          }
          if (refreshing) return firstRefresh.promise;
          return titledPage('linuxdo', 'linux.do 旧首页', 'ld:2');
        }
        if (cursor === 'ld:3') return titledPage('linuxdo', 'linux.do 第三页');
        if (scenario === 'failed head') return titledPage('linuxdo', 'linux.do 旧历史', 'ld:3');
        if (initialLinuxDoSecondPage) {
          initialLinuxDoSecondPage = false;
          throw new Error('linux.do 历史暂时不可用');
        }
        if (!retrySignal) {
          retrySignal = signal;
          return sourceRetry.promise;
        }
        return titledPage('linuxdo', 'linux.do 旧刷新回执');
      });
      const gateway = authorizedNotificationGateway({
        adapters: {
          nodeseek: listAdapter({ listPage: nodeSeek }),
          linuxdo: listAdapter({ listPage: linuxDo }),
          yaohuo: listAdapter({ listPage: jest.fn(async () => titledPage('yaohuo', '妖火')) })
        },
        readAccess: aggregateAccess(identities)
      });
      const runtime = twoSiteRuntime(gateway, identities);
      const view = await renderNotifications(runtime);
      try {
        expect(await view.findByText('linux.do 旧首页')).toBeTruthy();
        await loadNextMessages(view, 'NodeSeek 旧历史');
        if (scenario === 'failed head') expect(await view.findByText('linux.do 旧历史')).toBeTruthy();
        else expect(await view.findByRole('button', { name: '重试 linux.do' })).toBeTruthy();
        refreshing = true;
        await fireEvent.press(view.getByTestId('notification-list-refresh'));
        if (scenario !== 'failed head') {
          await waitFor(() => expect(linuxDo).toHaveBeenCalledTimes(3));
          await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
          await waitFor(() => expect(retrySignal).toBeDefined());
          if (scenario === 'retry settles first') {
            await act(async () => sourceRetry.resolve(titledPage('linuxdo', 'linux.do 新重试成功', 'ld:3')));
          }
        }
        await act(async () =>
          firstRefresh.resolve(
            titledPage('linuxdo', 'linux.do 刷新首页', scenario === 'incompatible cursor' ? 'ld:other' : 'ld:2')
          )
        );
        expect(await view.findByText('NodeSeek 新首页')).toBeTruthy();
        expect(view.queryByText('NodeSeek 旧历史')).toBeNull();
        if (scenario !== 'failed head') {
          expect(retrySignal?.aborted).toBe(false);
          await act(async () => sourceRetry.resolve(titledPage('linuxdo', 'linux.do 新重试成功', 'ld:3')));
          expect(await view.findByText('linux.do 新重试成功')).toBeTruthy();
          expect(view.queryByText('linux.do 旧刷新回执')).toBeNull();
          expect(
            view.getByText(scenario === 'incompatible cursor' ? 'linux.do 旧首页' : 'linux.do 刷新首页')
          ).toBeTruthy();
        } else {
          expect(view.getByText('linux.do 旧历史')).toBeTruthy();
          expect(linuxDo.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, 'ld:2', undefined]);
          await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
          expect(await view.findByText('linux.do 新重试首页')).toBeTruthy();
          expect(view.getByText('linux.do 旧历史')).toBeTruthy();
          await loadNextMessages(view, 'linux.do 第三页');
          expect(linuxDo.mock.calls.map(([request]) => request.cursor)).toEqual([
            undefined,
            'ld:2',
            undefined,
            undefined,
            'ld:3'
          ]);
        }
      } finally {
        firstRefresh.resolve(titledPage('linuxdo', 'linux.do 清理首页'));
        sourceRetry.resolve(titledPage('linuxdo', 'linux.do 清理重试'));
      }
    }
  );

  it('includes unread linux.do direct chats on the aggregate first page and source retry (NOTIFY-01)', async () => {
    let unavailable: 'notifications' | 'directory' | undefined;
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/session/current.json')
        return Response.json({ current_user: { username: 'alice', grouped_unread_notifications: {} } });
      if (url.pathname === '/notifications') {
        if (unavailable === 'notifications') throw new Error('读取消息失败');
        return Response.json({ notifications: [] });
      }
      if (url.pathname !== '/chat/api/me/channels') throw new Error('Unexpected request');
      if (unavailable === 'directory') throw new Error('读取私聊失败');
      return Response.json({
        direct_message_channels: [
          { id: 71, title: 'Bob' },
          { id: 72, title: 'Carol' }
        ],
        public_channels: [],
        tracking: { channel_tracking: { 71: { unread_count: 1 }, 72: { unread_count: 0 } } }
      });
    };
    const identityKey = 'linuxdo:7';
    const gateway = authorizedNotificationGateway({
      readAccess: () => ({ identityKey, userId: '7', username: 'alice', fetcher })
    });
    expect((await gateway.readUnreadSnapshot('linuxdo')).total).toBe(1);
    const view = await renderNotifications({
      ...routeRuntime(gateway),
      visibleNotificationSources: ['linuxdo'],
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: identityKey },
      identitySignature: identityKey
    });
    await view.findByLabelText(/已读，Carol，私聊/);
    await fireEvent(view.getByLabelText('只看未读'), 'valueChange', true);
    await view.findByLabelText(/未读，Bob，私聊/);
    expect(view.queryByLabelText(/已读，Carol，私聊/)).toBeNull();

    unavailable = 'directory';
    await fireEvent.press(view.getByTestId('notification-list-refresh'));
    await view.findByText(/私聊会话暂时未能完整加载/);
    expect(view.queryByText('暂无未读消息')).toBeNull();
    unavailable = 'notifications';
    await fireEvent.press(view.getByTestId('notification-list-refresh'));
    const retry = await view.findByRole('button', { name: '重试 linux.do' });
    unavailable = undefined;
    await fireEvent.press(retry);
    await view.findByLabelText(/未读，Bob，私聊/);
    expect(view.queryByText(/私聊会话暂时未能完整加载/)).toBeNull();
  });

  function beginPollTest() {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    focusManager.setFocused(true);
    appQueryClient.clear();
    const pendingBackfill = Promise.withResolvers<NotificationPage>();
    const pendingPollNodeSeek = Promise.withResolvers<NotificationPage>();

    async function finish(view: InboxView, resume?: Promise<string>) {
      pendingBackfill.resolve(completeNotificationPage());
      pendingPollNodeSeek.resolve(completeNotificationPage());
      await resume?.catch(() => undefined);
      await view.unmount();
      appQueryClient.clear();
      focusManager.setFocused(true);
      jest.useRealTimers();
    }
    return { pendingBackfill, pendingPollNodeSeek, finish };
  }

  it.each(['poll-first', 'backfill-first'] as const)(
    'keeps pending linuxdo verification backfill eligible and clears its block when 60s poll only reads NodeSeek (%s)',
    async (order) => {
      const { pendingBackfill, pendingPollNodeSeek, finish } = beginPollTest();
      const identities = aggregateIdentities();

      let nodeSeekInitialCalls = 0;
      let linuxdoCalls = 0;
      const requestedLinuxdoCursors: (string | null | undefined)[] = [];
      const requestedNodeSeekCursors: (string | null | undefined)[] = [];

      const gateway = aggregateListGateway(identities, {
        nodeseek: jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
          requestedNodeSeekCursors.push(cursor);
          if (!cursor) {
            nodeSeekInitialCalls += 1;
            if (nodeSeekInitialCalls === 1) {
              return singleNotificationPage('nodeseek', 'ns-1', 'NodeSeek 首轮消息', 'ns-2');
            }
            return pendingPollNodeSeek.promise;
          }
          return singleNotificationPage('nodeseek', 'ns-p2', 'NodeSeek 轮询次页');
        }),
        linuxdo: jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
          requestedLinuxdoCursors.push(cursor);
          if (!cursor) {
            linuxdoCalls += 1;
            if (linuxdoCalls === 1) {
              throw Object.assign(new Error('请先完成 Cloudflare 验证'), { verificationRequired: true });
            }
            return pendingBackfill.promise;
          }
          return singleNotificationPage('linuxdo', 'ld-p2', 'linuxdo 补读次页');
        })
      });
      const listAllPageSpy = jest.spyOn(gateway, 'listAllPage');
      const requestedAllSources = () => listAllPageSpy.mock.calls.map(([options]) => options.sources);
      const listPageSpy = jest.spyOn(gateway, 'listPage');

      const fixture = trackReadBlocks(twoSiteRuntime(gateway, identities));
      const { publish } = fixture;
      const verificationRequest = captureVerification(fixture.runtime);
      const { clearReadBlock } = fixture.runtime;

      let resumePromise: Promise<string> | undefined;
      const view = await renderWithQuery(
        <MutableNotificationRuntime initial={fixture.runtime} publish={publish} tree={notificationsTree} />
      );
      try {
        expect(await view.findByText('NodeSeek 首轮消息')).toBeTruthy();
        expect(await view.findByRole('button', { name: '去验证 linux.do' })).toBeTruthy();
        expect(fixture.runtime.getReadBlock('linuxdo')?.kind).toBe('verification-required');

        await fireEvent.press(view.getByRole('button', { name: '去验证 linux.do' }));
        expect(verificationRequest.recovery).toBeDefined();

        // Start linux.do verification backfill; linux.do read block is still active until backfill completes.
        await act(async () => {
          resumePromise = verificationRequest.recovery!.resume();
        });
        await waitFor(() => expect(linuxdoCalls).toBe(2));

        // Trigger the 60s aggregate poll while linux.do backfill is still pending.
        await actAndWait(() => jest.advanceTimersByTimeAsync(60_000));
        await waitFor(() => expect(nodeSeekInitialCalls).toBe(2));
        expect(requestedAllSources()).toEqual([['nodeseek', 'linuxdo'], ['nodeseek']]);

        const settlePoll = async () => {
          await actResolveAndWait(
            pendingPollNodeSeek,
            () => Promise.resolve(),
            singleNotificationPage('nodeseek', 'ns-poll-1', 'NodeSeek 轮询新消息', 'ns-poll-2')
          );
        };
        const settleBackfill = async () => {
          await actResolveAndWait(
            pendingBackfill,
            () => Promise.resolve(),
            singleNotificationPage('linuxdo', 'ld-bf-1', 'linuxdo 验证补读消息', 'ld-2')
          );
        };

        if (order === 'poll-first') {
          await settlePoll();
          await settleBackfill();
        } else {
          await settleBackfill();
          await settlePoll();
        }

        const outcome = await act(async () => resumePromise);
        expect(outcome).toBe('completed');
        expect(await view.findByText('NodeSeek 轮询新消息')).toBeTruthy();
        expect(await view.findByText('linuxdo 验证补读消息')).toBeTruthy();
        expect(fixture.runtime.getReadBlock('linuxdo')).toBeUndefined();
        expect(clearReadBlock).toHaveBeenCalledWith('linuxdo', 0);
        expect(view.queryByRole('button', { name: '去验证 linux.do' })).toBeNull();

        // Next pagination continues with BOTH NodeSeek's new poll cursor and linux.do's backfill cursor.
        await openNextPage(view, 'NodeSeek 轮询次页');
        expect(await view.findByText('linuxdo 补读次页')).toBeTruthy();
        expect(requestedAllSources()).toEqual([['nodeseek', 'linuxdo'], ['nodeseek'], ['nodeseek', 'linuxdo']]);
        expect(requestedNodeSeekCursors).toEqual([undefined, undefined, 'ns-poll-2']);
        expect(requestedLinuxdoCursors).toEqual([undefined, undefined, 'ld-2']);
        expect(listPageSpy.mock.calls.filter(([site]) => site === 'linuxdo')).toHaveLength(1);
      } finally {
        await finish(view, resumePromise);
      }
    }
  );

  it.each(['success', 'failure'] as const)(
    'prevents a stale offset pagination callback from reattaching after a full-chain refresh and continues from the new cursor (%s)',
    async (outcome) => {
      focusManager.setFocused(true);
      const identities = aggregateIdentities();
      const pendingOldOffset = Promise.withResolvers<NotificationPage>();
      let refreshStarted = false;
      let oldOffsetStarted = false;
      const linuxdoCursors: (string | null | undefined)[] = [];
      const nodeSeekCursors: (string | null | undefined)[] = [];

      const gateway = aggregateListGateway(identities, {
        nodeseek: jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
          nodeSeekCursors.push(cursor);
          if (!cursor) {
            return refreshStarted
              ? singleNotificationPage('nodeseek', 'ns-r1', 'NodeSeek 刷新首页', 'ns-r2')
              : singleNotificationPage('nodeseek', 'ns-1', 'NodeSeek 初始首页', 'ns-2');
          }
          if (cursor === 'ns-2') {
            return singleNotificationPage('nodeseek', 'ns-2', 'NodeSeek 旧第2页');
          }
          return singleNotificationPage('nodeseek', 'ns-r2', 'NodeSeek 新链第2页');
        }),
        linuxdo: jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
          linuxdoCursors.push(cursor);
          if (!cursor) {
            return refreshStarted
              ? singleNotificationPage('linuxdo', 'ld-r1', 'linuxdo 刷新首页', 'ld-r2')
              : singleNotificationPage('linuxdo', 'ld-1', 'linuxdo 初始首页', 'ld-2');
          }
          return singleNotificationPage('linuxdo', 'ld-r2', 'linuxdo 新链第2页');
        })
      });
      // Simulate an aggregate transport whose older offset call settles even after abort.
      const originalListAll = gateway.listAllPage;
      jest.spyOn(gateway, 'listAllPage').mockImplementation(async (options) => {
        if (options.cursors?.linuxdo === 'ld-2') {
          oldOffsetStarted = true;
          try {
            const page = await pendingOldOffset.promise;
            return {
              items: page.items,
              errors: {},
              qualities: { linuxdo: page.quality },
              nextCursors: { linuxdo: page.cursor },
              hasMore: page.hasMore
            };
          } catch (error) {
            return {
              items: [],
              errors: { linuxdo: sourceErrorFromUnknown('linuxdo', error) },
              qualities: { linuxdo: 'invalid' },
              nextCursors: { linuxdo: null },
              hasMore: false
            };
          }
        }
        return originalListAll(options);
      });

      const reportReadError = jest.fn();
      const runtime: NotificationRouteRuntimeValue = {
        ...twoSiteRuntime(gateway, identities),
        reportReadError
      };

      const view = await renderNotifications(runtime);
      try {
        expect(await view.findByText('linuxdo 初始首页')).toBeTruthy();

        // Start forward pagination with old offset cursor ld-2.
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await waitFor(() => expect(oldOffsetStarted).toBe(true));

        // Full-chain refresh starts and replaces page chain with ld-r2 / ns-r2.
        refreshStarted = true;
        await fireEvent.press(view.getByTestId('notification-list-refresh'));
        expect(await view.findByText('linuxdo 刷新首页')).toBeTruthy();

        // Late old offset callback settles after full-chain refresh completed.
        await act(async () => {
          if (outcome === 'success') {
            pendingOldOffset.resolve(singleNotificationPage('linuxdo', 'ld-old-2', '旧分页回调消息', 'ld-old-3'));
          } else {
            pendingOldOffset.reject(Object.assign(new Error('旧分页验证失败'), { verificationRequired: true }));
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });

        expectNoTexts(view, '旧分页回调消息', '旧分页验证失败');
        expect(reportReadError).not.toHaveBeenCalled();

        await openNextPage(view, 'linuxdo 新链第2页');
        expect(await view.findByText('NodeSeek 新链第2页')).toBeTruthy();
        expect(linuxdoCursors).not.toContain('ld-old-3');
        expect(linuxdoCursors.at(-1)).toBe('ld-r2');
        expect(nodeSeekCursors.at(-1)).toBe('ns-r2');
      } finally {
        pendingOldOffset.resolve(completeNotificationPage());
      }
    }
  );

  it.each(['blur', 'account-switch', 'verification-cancel'] as const)(
    'stops stale verification backfill after waiting for an aggregate poll when %s happens mid-wait',
    async (change) => {
      const { pendingBackfill, pendingPollNodeSeek, finish } = beginPollTest();
      let linuxdoIdentity = 'linuxdo:userA';
      let linuxdoEpoch = 0;

      const verification = new AbortController();
      let backfillSignal: AbortSignal | undefined;
      let nodeSeekInitialCalls = 0;
      let linuxdoUserACalls = 0;

      const gateway = createNotificationGateway({
        privateWriteAllowed: (source, id) => (source === 'linuxdo' ? id === linuxdoIdentity : true),
        onSessionExpired: () => undefined,
        requestAccountRecheck: () => undefined,
        adapters: {
          nodeseek: listAdapter({
            listPage: jest.fn(async () => {
              nodeSeekInitialCalls += 1;
              if (nodeSeekInitialCalls === 1) {
                return singleNotificationPage('nodeseek', 'ns-a1', 'NodeSeek 首轮消息');
              }
              if (nodeSeekInitialCalls === 2) return pendingPollNodeSeek.promise;
              return singleNotificationPage('nodeseek', 'ns-b1', 'NodeSeek 切换后消息');
            })
          }),
          linuxdo: listAdapter({
            listPage: jest.fn(async ({ identityKey, signal }: NotificationAdapterAccess) => {
              if (identityKey === 'linuxdo:userA') {
                linuxdoUserACalls += 1;
                if (linuxdoUserACalls === 1) {
                  throw Object.assign(new Error('请先完成 Cloudflare 验证'), { verificationRequired: true });
                }
                if (linuxdoUserACalls === 2) {
                  backfillSignal = signal;
                  return pendingBackfill.promise;
                }
                return singleNotificationPage('linuxdo', 'ld-fresh-bf', 'linuxdo 新验证补读消息');
              }
              return singleNotificationPage('linuxdo', 'ld-b1', 'linuxdo userB 新账号消息');
            })
          }),
          yaohuo: emptyNotificationAdapter()
        },
        readAccess: (source) =>
          source === 'linuxdo'
            ? { fetcher: unexpectedFetch, identityKey: linuxdoIdentity, userId: linuxdoIdentity.split(':')[1]! }
            : { fetcher: unexpectedFetch, identityKey: 'nodeseek:1', userId: '1' },
        requestSessionEpoch: (source) => (source === 'linuxdo' ? linuxdoEpoch : 0),
        privateAccessAllowed: (source, id) => (source === 'linuxdo' ? id === linuxdoIdentity : true),
        sourceAllowed: () => true
      });
      const listAllPageSpy = jest.spyOn(gateway, 'listAllPage');
      const listPageSpy = jest.spyOn(gateway, 'listPage');
      const requestedAllSources = () => listAllPageSpy.mock.calls.map(([options]) => options.sources);
      const requestedListPageSources = () => listPageSpy.mock.calls.map(([source]) => source);

      const oldSignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:userA';
      const oldQueryKey = aggregateListKey(oldSignature);
      const fixture = trackReadBlocks(
        twoSiteRuntime(gateway, { nodeseek: 'nodeseek:1', linuxdo: 'linuxdo:userA' }, oldSignature)
      );
      const { publish } = fixture;
      const verificationRequest = captureVerification(fixture.runtime);
      const { clearReadBlock } = fixture.runtime;
      const { navigation, tree } = createNotificationStack();
      let resumePromise: Promise<string> | undefined;
      const view = await renderWithQuery(
        <MutableNotificationRuntime initial={fixture.runtime} publish={publish} tree={tree} />
      );
      try {
        expect(await view.findByText('NodeSeek 首轮消息')).toBeTruthy();
        await fireEvent.press(await view.findByRole('button', { name: '去验证 linux.do' }));

        await act(async () => {
          resumePromise = verificationRequest.recovery!.resume(verification.signal);
        });
        await waitFor(() => expect(linuxdoUserACalls).toBe(2));

        // 60s aggregate poll launches reading ONLY NodeSeek while linux.do backfill is in flight.
        await actAndWait(() => jest.advanceTimersByTimeAsync(60_000));
        await waitFor(() => expect(nodeSeekInitialCalls).toBe(2));
        const poll = listAllPageSpy.mock.results[1];
        if (poll?.type !== 'return') throw new Error('Expected a pending aggregate poll');
        const query = appQueryClient.getQueryCache().find({ queryKey: oldQueryKey, exact: true });
        expect(query?.state.fetchStatus).toBe('fetching');

        // linux.do backfill resolves its transport first and now waits for the in-flight aggregate poll to settle.
        await actResolveAndWait(
          pendingBackfill,
          () => Promise.resolve(),
          singleNotificationPage('linuxdo', 'ld-stale-bf', 'linuxdo 旧验证补读消息', 'ld-stale-2')
        );

        if (change === 'blur') {
          await act(async () => navigation.navigate('Other'));
          expect(await view.findByText('其他页面')).toBeTruthy();
        } else if (change === 'account-switch') {
          linuxdoIdentity = 'linuxdo:userB';
          linuxdoEpoch = 1;
          fixture.runtime = {
            ...fixture.runtime,
            readBlocks: {},
            identityKeys: { nodeseek: 'nodeseek:1', linuxdo: 'linuxdo:userB' },
            identitySignature: 'nodeseek|linuxdo:nodeseek:1|linuxdo:userB',
            sessionEpochs: { ...fixture.runtime.sessionEpochs, linuxdo: 1 }
          };
          await act(async () => publish.current?.(fixture.runtime));
        } else {
          verification.abort();
          verificationRequest.recovery!.cancel?.();
          expect(backfillSignal?.aborted).toBe(true);
        }

        await actResolveAndWait(
          pendingPollNodeSeek,
          () => poll.value,
          singleNotificationPage('nodeseek', 'ns-old-poll', 'NodeSeek 过期轮询消息')
        );
        await waitFor(() => expect(query?.state.fetchStatus).toBe('idle'));

        const outcome = await act(async () => resumePromise);
        expect(outcome).toBe('stale');
        expect(clearReadBlock).not.toHaveBeenCalledWith('linuxdo', 0);
        const oldCached = appQueryClient.getQueryData<{ pages: { items: ForumNotification[] }[] }>(oldQueryKey);
        const oldIds = () => oldCached?.pages.flatMap((page) => page.items.map((item) => item.id));
        expect(oldIds()).not.toContain('ld-stale-bf');
        expect(view.queryByText('linuxdo 旧验证补读消息')).toBeNull();
        expect(requestedListPageSources()).toEqual(['linuxdo']);
        if (change === 'verification-cancel') {
          expect(oldIds()).toContain('ns-old-poll');
          const canceled = verificationRequest.recovery;
          await fireEvent.press(await view.findByRole('button', { name: '去验证 linux.do' }));
          expect(verificationRequest.recovery).not.toBe(canceled);
          const nextVerification = new AbortController();
          expect(await act(() => verificationRequest.recovery!.resume(nextVerification.signal))).toBe('completed');
          expect(await view.findByText('linuxdo 新验证补读消息')).toBeTruthy();
          expect(requestedListPageSources()).toEqual(['linuxdo', 'linuxdo']);
        } else if (change === 'account-switch') {
          expect(oldIds()).not.toContain('ns-old-poll');
          expect(await view.findByText('linuxdo userB 新账号消息')).toBeTruthy();
          expect(requestedAllSources()).toEqual([['nodeseek', 'linuxdo'], ['nodeseek'], ['nodeseek', 'linuxdo']]);
        } else {
          expect(oldIds()).not.toContain('ns-old-poll');
          expect(requestedAllSources()).toEqual([['nodeseek', 'linuxdo'], ['nodeseek']]);
        }
      } finally {
        await finish(view, resumePromise);
      }
    }
  );

  it.each(['nodeseek', 'all'] as const)(
    'keeps the new session paginating %s when an earlier mark-all settles late',
    async (source) => {
      let runtime: NotificationRouteRuntimeValue;
      const receipt = Promise.withResolvers<NotificationMarkResult>();
      const next = Promise.withResolvers<NotificationPage>();
      const markAllRead = jest.fn(() => receipt.promise);
      const listPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) =>
        cursor ? next.promise : singleNotificationPage('nodeseek', 'first', '第一页消息', 'next')
      );
      const adapter = {
        ...listAdapter({ getCategories: async () => [{ id: 'all', label: '全部' }], listPage }),
        markAllRead
      };
      const gateway = runtimeNotificationGateway('nodeseek', () => runtime, {
        adapters: { ...notificationAdapters, nodeseek: adapter },
        readAccess: () => ({
          fetcher: unexpectedFetch,
          identityKey: runtime.identityKeys.nodeseek!,
          userId: runtime.identityKeys.nodeseek!.split(':')[1]!
        })
      });
      runtime = routeRuntime(gateway);
      runtime.composer.isWritableSessionTicketCurrent = ({ identityKey, sessionEpoch }) =>
        identityKey === runtime.identityKeys.nodeseek && sessionEpoch === runtime.sessionEpochs.nodeseek;
      const { tree } = createNotificationStack({ source: 'nodeseek' });
      const alert = confirmMarkAll();
      const secondPage = singleNotificationPage('nodeseek', 'second', '第二页消息');
      try {
        const view = await renderWithQuery(tree(runtime));
        await fireEvent.press(await view.findByTestId('notification-mark-all'));
        await waitFor(() => expect(markAllRead).toHaveBeenCalledTimes(1));
        runtime =
          source === 'nodeseek'
            ? { ...runtime, identityKeys: { nodeseek: 'nodeseek:other' }, identitySignature: 'nodeseek:other' }
            : { ...runtime, sessionEpochs: { ...runtime.sessionEpochs, nodeseek: 1 } };
        await view.rerender(tree(runtime));
        if (source === 'all') await fireEvent.press(view.getByTestId('notification-source-all'));
        await view.findByText('第一页消息');
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await waitFor(() => expect(listPage.mock.calls.at(-1)?.[0].cursor).toBe('next'));
        const pageSignal = listPage.mock.calls.at(-1)![0].signal;
        await act(async () => receipt.resolve({ confirmed: true }));
        expect(pageSignal?.aborted).toBe(false);
        await act(async () => next.resolve(secondPage));
        expect(await view.findByText('第二页消息')).toBeTruthy();
        expect(runtime.notify).not.toHaveBeenCalled();
      } finally {
        receipt.resolve({ confirmed: true });
        next.resolve(secondPage);
        alert.mockRestore();
      }
    }
  );

  it('cancels an in-flight mark-all when the selected account changes', async () => {
    const writeAccess = Promise.withResolvers<NotificationAdapterAccess>();
    let accessCalls = 0;
    const sourceAdapter: NotificationAdapter = {
      ...listAdapter({
        getCategories: jest.fn(async () => [{ id: 'all', label: '全部' }]),
        listPage: jest.fn(async () => completeNotificationPage())
      }),
      markAllRead: jest.fn(async () => ({ confirmed: true }))
    };
    const gateway = authorizedNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: sourceAdapter,
        yaohuo: sourceAdapter
      },
      readAccess: async () => {
        accessCalls += 1;
        if (accessCalls <= 2)
          return { fetcher: unexpectedFetch, identityKey: 'nodeseek:new-account', userId: 'new-account' };
        if (accessCalls === 3) return writeAccess.promise;
        return { fetcher: unexpectedFetch, identityKey: 'nodeseek:next-account', userId: 'next-account' };
      }
    });
    const markAll = jest.spyOn(gateway, 'markAllRead');
    let runtime = routeRuntime(gateway);
    const route = {
      key: 'notifications',
      name: 'notifications' as const,
      params: { source: 'nodeseek' as const }
    };
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const screen = () => (
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute navigation={navigation as never} route={route} />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );
    const alert = confirmMarkAll();

    try {
      const view = await renderWithQuery(screen());
      await waitFor(() => expect(view.getByLabelText('将 NodeSeek 全部标记为已读')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('将 NodeSeek 全部标记为已读'));
      await waitFor(() => expect(accessCalls).toBe(3));
      const { signal } = markAll.mock.calls[0][1];
      expect(signal.aborted).toBe(false);

      runtime = {
        ...runtime,
        identityKeys: { nodeseek: 'nodeseek:next-account' },
        identitySignature: 'nodeseek:next-account'
      };
      await view.rerender(screen());
      expect(signal.aborted).toBe(true);
      writeAccess.resolve({ fetcher: unexpectedFetch, identityKey: 'nodeseek:next-account', userId: 'next-account' });

      await waitFor(() => expect(view.getByLabelText('将 NodeSeek 全部标记为已读')).toBeTruthy());
      await waitFor(() =>
        expect(jest.mocked(runtime.refreshSnapshots).mock.calls.flatMap(([target]) => target ?? [])).toEqual([
          { source: 'nodeseek', identityKey: 'nodeseek:new-account', sessionEpoch: 0 }
        ])
      );
      expectNoCalls({ markAllRead: sourceAdapter.markAllRead, notify: runtime.notify });
    } finally {
      alert.mockRestore();
    }
  });
});
