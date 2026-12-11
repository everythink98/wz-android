import './mockMessageReplySheet';
import {
  mockListNavigationProps,
  mockNotificationListProbe,
  notification,
  type FocusTestStackParamList,
  FocusTestStack,
  MutableNotificationRuntime,
  routeRuntime,
  privateMessageRow
} from './notificationRouteFixture';
import { projectTestAccountSessions, testAccountUser } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { defaultScheduler, focusManager, notifyManager } from '@tanstack/react-query';
import { Alert, Text, type AlertButton } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ForumNotification, NotificationMarkResult, NotificationPage } from '@/domain/notifications/models';
import type { SourceErrorInfo } from '@/domain/forum/models';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { createSiteSessionStates } from '@/domain/session/siteSessionState';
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
import { createNotificationGateway } from '@/sources/notificationGateway';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, fireEvent, render, waitFor } from '../render';

function renderSourceNotifications(runtime: NotificationRouteRuntimeValue, source: NotificationSource) {
  return render(
    <NotificationRouteRuntimeProvider value={runtime}>
      <NavigationContainer>
        <FocusTestStack.Navigator>
          <FocusTestStack.Screen name="notifications" initialParams={{ source }}>
            {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
          </FocusTestStack.Screen>
        </FocusTestStack.Navigator>
      </NavigationContainer>
    </NotificationRouteRuntimeProvider>,
    { wrapper: QueryTestWrapper }
  );
}

describe('notification list route', () => {
  it.each(['storage', 'permission'] as const)(
    'recovers a %s initialization failure through the real route retry',
    async (failure) => {
      appQueryClient.clear();
      const stored = defaultNotificationState();
      stored.sources.nodeseek.identityKey = 'nodeseek:42';
      stored.sources.nodeseek.baselineReady = true;
      stored.sources.nodeseek.deliveredIds = ['existing-watermark'];
      let persisted = JSON.stringify(stored);
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
        persisted = value;
      });
      if (failure === 'storage')
        jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('injected storage read'));
      else jest.mocked(notificationPermissionGranted).mockRejectedValueOnce(new Error('injected permission probe'));
      const sessions = projectTestAccountSessions(
        createSiteSessionStates({
          nodeseek: {
            site: 'nodeseek',
            status: 'logged-in',
            cookieSummary: [],
            isVerifying: false,
            currentUser: { source: 'nodeseek', id: '42', username: 'alice', url: 'https://www.nodeseek.com/space/42' }
          }
        })
      );
      function Harness() {
        const runtime = useNotificationsRuntime({
          appActive: true,
          contentSourcesReady: true,
          enabledNotificationSources: ['nodeseek'],
          fetcher: async (url) =>
            new Response(JSON.stringify(url.endsWith('/unread-count') ? { reply: 0 } : { data: [] })),
          getLinuxDoUserAgent: () => 'test',
          getNodeSeekUserAgent: () => 'test',
          onSessionExpired: jest.fn(),
          requestAccountRecheck: jest.fn(() => undefined),
          openSource: () => true,
          privateAccessAllowed: () => true,
          remoteReady: true,
          sessionEpochs: initialForumSessionEpochs,
          sessions
        });
        return (
          <NotificationRouteRuntimeProvider value={{ ...routeRuntime(runtime.gateway), ...runtime }}>
            <NavigationContainer>
              <FocusTestStack.Navigator initialRouteName="notifications">
                <FocusTestStack.Screen name="notifications">
                  {(props) => (
                    <NotificationsRoute navigation={props.navigation as never} route={props.route as never} />
                  )}
                </FocusTestStack.Screen>
              </FocusTestStack.Navigator>
            </NavigationContainer>
          </NotificationRouteRuntimeProvider>
        );
      }
      const view = await render(<Harness />, { wrapper: QueryTestWrapper });
      try {
        await waitFor(() => expect(view.getByText('重试通知初始化')).toBeTruthy());
        expect(view.queryByText('请先登录')).toBeNull();
        if (failure === 'storage')
          expect(JSON.parse(persisted).sources.nodeseek.deliveredIds).toEqual(['existing-watermark']);
        await fireEvent.press(view.getByText('重试通知初始化'));
        await waitFor(() => expect(view.queryByText('重试通知初始化')).toBeNull());
        await waitFor(() => expect(view.getByText('暂无消息')).toBeTruthy());
        expect(JSON.parse(persisted).sources.nodeseek.deliveredIds).toEqual(['existing-watermark']);
      } finally {
        await view.unmount();
        jest.mocked(AsyncStorage.getItem).mockImplementation(async () => null);
        jest.mocked(AsyncStorage.setItem).mockImplementation(async () => undefined);
        jest.mocked(notificationPermissionGranted).mockResolvedValue(false);
      }
    }
  );

  it.each([
    { action: 'first snapshot pending', remaining: 0 },
    { action: 'return during read', remaining: 0 },
    { action: 'return during read', remaining: 1 },
    { action: 'return during read', remaining: 2 },
    { action: 'confirmed read', remaining: 0 },
    { action: 'return during mark all', remaining: 0 },
    { action: 'confirmed mark all', remaining: 0 },
    { action: 'pull to refresh', remaining: 0 },
    { action: 'reopen notifications', remaining: 0 }
  ])('reconciles $remaining unread after $action', async ({ action, remaining }) => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    appQueryClient.clear();
    let persisted: string | null = null;
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    let unread = 2;
    const markAllCounts = { atMe: 1, reply: 1, message: 1 };
    const markedGroups: string[] = [];
    const snapshotsAfterMarkAll: (typeof markAllCounts)[] = [];
    let snapshotReads = 0;
    const firstSnapshot = Promise.withResolvers<Response>();
    let writeSignal: AbortSignal | undefined;
    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/unread-count')) {
        snapshotReads += 1;
        if (action === 'first snapshot pending' && snapshotReads === 1) return firstSnapshot.promise;
        if (action === 'confirmed mark all') {
          const snapshot = { ...markAllCounts };
          if (markedGroups.length === 3) snapshotsAfterMarkAll.push(snapshot);
          return new Response(JSON.stringify(snapshot), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            atMe: 0,
            reply: action === 'first snapshot pending' ? 0 : unread,
            message: action === 'first snapshot pending' ? unread : 0
          }),
          { status: 200 }
        );
      }
      if (url.includes('/markViewed')) {
        if (action === 'confirmed mark all') {
          const request = new URL(url);
          expect(init?.method).toBe('POST');
          expect(request.search).toBe('?all=true');
          const group = request.pathname.split('/').at(-2);
          if (group === 'at-me') markAllCounts.atMe = 0;
          else if (group === 'reply-to-me') markAllCounts.reply = 0;
          else if (group === 'message') markAllCounts.message = 0;
          else throw new Error('Unexpected mark-all notification group');
          markedGroups.push(group);
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        // The server has applied the read; returning cancels receipt of its response.
        unread = remaining;
        if (action === 'confirmed read' || action === 'first snapshot pending')
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        writeSignal = init?.signal || undefined;
        return new Promise<Response>((_resolve, reject) => {
          writeSignal?.addEventListener('abort', () => reject(new Error('操作已取消')), { once: true });
        });
      }
      if (url.endsWith('/message/with/9')) {
        return new Response(JSON.stringify({ msgArray: [privateMessageRow(20), privateMessageRow(21)] }));
      }
      if (new URL(url).pathname.endsWith('/list')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: [],
          isVerifying: false,
          currentUser: {
            source: 'nodeseek',
            id: 'read-badge',
            username: 'reader',
            url: 'https://www.nodeseek.com/space/read-badge'
          }
        }
      })
    );
    const options = {
      appActive: true,
      contentSourcesReady: true,
      enabledNotificationSources: ['nodeseek'] as const,
      fetcher,
      getLinuxDoUserAgent: () => 'test',
      getNodeSeekUserAgent: () => 'test',
      onSessionExpired: jest.fn(),
      requestAccountRecheck: jest.fn(() => undefined),
      openSource: () => true,
      privateAccessAllowed: () => true,
      remoteReady: true,
      sessionEpochs: initialForumSessionEpochs,
      sessions
    };
    const navigationRef = createNavigationContainerRef<FocusTestStackParamList>();
    function Harness() {
      const runtime = useNotificationsRuntime(options);
      return (
        <>
          <Text testID="unread-total">{runtime.unreadTotal}</Text>
          <NotificationRouteRuntimeProvider value={{ ...routeRuntime(runtime.gateway), ...runtime }}>
            <NavigationContainer ref={navigationRef}>
              <FocusTestStack.Navigator initialRouteName="Other">
                <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
                <FocusTestStack.Screen name="notifications">
                  {(props) => (
                    <NotificationsRoute navigation={props.navigation as never} route={props.route as never} />
                  )}
                </FocusTestStack.Screen>
                <FocusTestStack.Screen name="NotificationDetail">
                  {(props) => (
                    <NotificationDetailRoute navigation={props.navigation as never} route={props.route as never} />
                  )}
                </FocusTestStack.Screen>
              </FocusTestStack.Navigator>
            </NavigationContainer>
          </NotificationRouteRuntimeProvider>
        </>
      );
    }
    const view = await render(<Harness />, { wrapper: QueryTestWrapper });
    let alert: ReturnType<typeof jest.spyOn> | undefined;
    try {
      if (action === 'first snapshot pending') await waitFor(() => expect(snapshotReads).toBe(1));
      else
        await waitFor(() =>
          expect(view.getByTestId('unread-total').props.children).toBe(action === 'confirmed mark all' ? 3 : 2)
        );
      if (action === 'return during read' || action === 'confirmed read' || action === 'first snapshot pending') {
        await act(async () =>
          navigationRef.navigate('NotificationDetail', {
            notification:
              action === 'first snapshot pending'
                ? {
                    ...notification,
                    id: 'conversation:9',
                    kind: 'private-message',
                    unread: false,
                    target: { type: 'private-conversation', conversationId: '9' }
                  }
                : { ...notification, id: 'reply:read-badge', remoteReadId: '1', remoteGroup: 'reply-to-me' },
            identityKey: 'nodeseek:read-badge'
          })
        );
        if (action === 'first snapshot pending') {
          await waitFor(() =>
            expect(fetcher.mock.calls.some(([url]) => url.endsWith('/message/markViewed'))).toBe(true)
          );
          await act(async () => firstSnapshot.resolve(new Response(JSON.stringify({ atMe: 0, reply: 0, message: 2 }))));
          await waitFor(() => expect(snapshotReads).toBe(2));
        }
        if (action === 'return during read') await waitFor(() => expect(writeSignal).toBeDefined());
        else await waitFor(() => expect(view.getByTestId('unread-total').props.children).toBe(remaining));
        await act(async () => navigationRef.goBack());
        if (writeSignal) expect(writeSignal.aborted).toBe(true);
      } else if (action === 'return during mark all' || action === 'confirmed mark all') {
        await act(async () => navigationRef.navigate('notifications'));
        await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
        await waitFor(() => expect(view.getByText('全部已读')).toBeTruthy());
        alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
          buttons?.find((button) => button.text === '确认')?.onPress?.();
        });
        await fireEvent.press(view.getByText('全部已读'));
        if (action === 'confirmed mark all') {
          await waitFor(() => expect(markedGroups).toEqual(['at-me', 'reply-to-me', 'message']));
          await waitFor(() => expect(snapshotsAfterMarkAll).toContainEqual({ atMe: 0, reply: 0, message: 0 }));
          expect(navigationRef.getCurrentRoute()?.name).toBe('notifications');
        } else {
          await waitFor(() => expect(writeSignal).toBeDefined());
          await act(async () => navigationRef.goBack());
          expect(writeSignal?.aborted).toBe(true);
        }
      } else {
        await act(async () => navigationRef.navigate('notifications'));
        await waitFor(() => expect(view.getByText('暂无消息')).toBeTruthy());
        unread = remaining;
        if (action === 'pull to refresh') {
          await fireEvent.press(view.getByTestId('notification-list-refresh'));
        } else {
          await act(async () => navigationRef.goBack());
          await act(async () => navigationRef.navigate('notifications'));
        }
      }
      await waitFor(() => expect(view.getByTestId('unread-total').props.children).toBe(remaining));
      await waitFor(() => expect(JSON.parse(persisted!).sources.nodeseek.unreadCount).toBe(remaining));
    } finally {
      firstSnapshot.resolve(new Response(JSON.stringify({ atMe: 0, reply: 0, message: unread })));
      alert?.mockRestore();
      await view.unmount();
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => null);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async () => undefined);
    }
  });

  it.each(['foreground', 'background', 'resumed'] as const)(
    'keeps a notification retry login intent with its original foreground visit after %s',
    async (visit) => {
      appQueryClient.clear();
      const fetcher = jest.fn(async () => new Response('{"errors":["请求受限"]}', { status: 429 }));
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey: 'nodeseek:42', userId: '42', fetcher }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const accountCheck = Promise.withResolvers<AccountReconcileResult>();
      let runtime: NotificationRouteRuntimeValue = {
        ...routeRuntime(gateway),
        enabledNotificationSources: ['nodeseek'],
        activeSources: ['nodeseek'],
        identityKeys: { nodeseek: 'nodeseek:42' },
        identitySignature: 'nodeseek:42',
        reconcileAccountStatus: jest.fn(() => accountCheck.promise)
      };
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const tree = () => (
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator initialRouteName="notifications">
              <FocusTestStack.Screen name="notifications">
                {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route as never} />}
              </FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
      const view = await render(tree(), { wrapper: QueryTestWrapper });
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
        await act(async () => {
          accountCheck.resolve({ status: 'anonymous', session: createSiteSessionStates().nodeseek });
          await accountCheck.promise;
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
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );

  it.each(notificationSources)('opens %s login directly from its account-not-ready state', async (source) => {
    appQueryClient.clear();
    const gateway = {
      getCategories: jest.fn(),
      listPage: jest.fn(),
      listAllPage: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: [],
      identityKeys: {},
      identitySignature: 'none'
    } satisfies NotificationRouteRuntimeValue;
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    expect(view.getByText('登录后查看消息')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: /^去登录 / }));
    expect(runtime.openAccountSurface).toHaveBeenCalledWith(source, '请登录并确认账号身份。');
    expect(runtime.reconcileAccountStatus).not.toHaveBeenCalled();
    expect(gateway.getCategories).not.toHaveBeenCalled();
    expect(gateway.listPage).not.toHaveBeenCalled();
  });

  it.each(notificationSources)(
    'reconciles %s on an ordinary notification retry before opening its login surface',
    async (source) => {
      appQueryClient.clear();
      const fetcher = jest.fn(async () => {
        throw new Error('连接中断');
      });
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey: `${source}:42`, userId: '42', username: 'alice', fetcher }),
        sourceAllowed: () => true,
        privateAccessAllowed: () => true
      });
      const runtime = {
        ...routeRuntime(gateway),
        activeSources: [source],
        identityKeys: { [source]: `${source}:42` },
        identitySignature: `${source}:42`,
        reconcileAccountStatus: jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(async () => ({
          status: 'anonymous' as const,
          session: createSiteSessionStates()[source]
        }))
      } satisfies NotificationRouteRuntimeValue;
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(view.getByRole('button', { name: /^重试 / })).toBeTruthy());
      const before = fetcher.mock.calls.length;
      await fireEvent.press(view.getByRole('button', { name: /^重试 / }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledWith(source);
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
      expect(runtime.openAccountSurface).toHaveBeenCalledWith(source, '登录已失效，请重新登录。');
      expect(fetcher).toHaveBeenCalledTimes(before);
    }
  );

  it('resumes an explicit retry after returning while an older account check is pending', async () => {
    appQueryClient.clear();
    const accountCheck = Promise.withResolvers<AccountReconcileResult>();
    const retryResponse = Promise.withResolvers<Response>();
    let retryRead = false;
    const fetcher = jest.fn(async () => {
      if (retryRead) return retryResponse.promise;
      throw new Error('连接中断');
    });
    const gateway = createNotificationGateway({
      readAccess: () => ({ identityKey: 'linuxdo:user', userId: 'user', username: 'alice', fetcher }),
      sourceAllowed: () => true,
      privateAccessAllowed: () => true
    });
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:user' },
      identitySignature: 'linuxdo:user',
      reconcileAccountStatus: jest.fn(() => accountCheck.promise)
    } satisfies NotificationRouteRuntimeValue;
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer ref={navigation}>
          <FocusTestStack.Navigator>
            <FocusTestStack.Screen name="notifications">
              {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
            </FocusTestStack.Screen>
            <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy());
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
      await act(async () => navigation.navigate('Other'));
      await act(async () => navigation.goBack());
      await waitFor(() => expect(appQueryClient.isFetching()).toBe(0));
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(2);

      const readsBeforeRetry = fetcher.mock.calls.length;
      retryRead = true;
      await act(async () => {
        accountCheck.resolve({ status: 'same', session: createSiteSessionStates().linuxdo });
        await accountCheck.promise;
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(readsBeforeRetry + 1));
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(2);
      expect(runtime.openAccountSurface).not.toHaveBeenCalled();
      await act(async () => {
        retryResponse.resolve(new Response(JSON.stringify({ notifications: [] })));
        await retryResponse.promise;
      });
      await waitFor(() => expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull());
      expect(runtime.notify).not.toHaveBeenCalled();
    } finally {
      accountCheck.resolve({ status: 'stale' });
      retryResponse.resolve(new Response(JSON.stringify({ notifications: [] })));
      await view.unmount();
    }
  });

  it.each(['categories', 'list'] as const)(
    'recovers the exact LinuxDo %s read through the existing verification surface',
    async (failedRead) => {
      appQueryClient.clear();
      let challenged = true;
      const fetcher = jest.fn(async (input: RequestInfo | URL) => {
        const categories = String(input).includes('/site.json');
        if (challenged && categories === (failedRead === 'categories')) {
          return new Response('<title>Just a moment...</title>', {
            status: 403,
            headers: { 'content-type': 'text/html' }
          });
        }
        return new Response(JSON.stringify(categories ? { notification_types: {} } : { notifications: [] }), {
          headers: { 'content-type': 'application/json' }
        });
      });
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey: 'linuxdo:user', userId: 'user', username: 'alice', fetcher }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      let recovery: ReadRecovery | undefined;
      const runtime = {
        ...routeRuntime(gateway),
        activeSources: ['linuxdo'],
        identityKeys: { linuxdo: 'linuxdo:user' },
        identitySignature: 'linuxdo:user',
        openAccountSurface: jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(
          async (_source, _message, next) => {
            recovery = next && 'queryKey' in next ? next : undefined;
          }
        )
      } satisfies NotificationRouteRuntimeValue;
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: { source: 'linuxdo' } }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(view.getByRole('button', { name: '去验证 linux.do' })).toBeTruthy());
      const beforeOpen = fetcher.mock.calls.length;
      await fireEvent.press(view.getByRole('button', { name: '去验证 linux.do' }));
      expect(fetcher).toHaveBeenCalledTimes(beforeOpen);
      expect(recovery).toBeDefined();
      challenged = false;
      await act(async () => {
        expect(await recovery!.resume()).toBe('completed');
      });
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
    [429, 'same'],
    [403, 'anonymous'],
    [429, 'anonymous'],
    [403, 'verification'],
    [429, 'unknown']
  ] satisfies [number, 'same' | 'anonymous' | 'verification' | 'unknown'][])(
    'checks ambiguous HTTP %s once and handles %s without guessing expired login',
    async (status, outcome) => {
      appQueryClient.clear();
      let failed = true;
      const fetcher = jest.fn(async () =>
        failed
          ? new Response(JSON.stringify({ errors: ['请求受限'] }), { status })
          : new Response(JSON.stringify({ notifications: [] }))
      );
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey: 'linuxdo:user', userId: 'user', username: 'alice', fetcher }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      let finishCheck!: (result: AccountReconcileResult) => void;
      const runtime = {
        ...routeRuntime(gateway),
        activeSources: ['linuxdo'],
        identityKeys: { linuxdo: 'linuxdo:user' },
        identitySignature: 'linuxdo:user',
        reconcileAccountStatus: jest.fn(
          () =>
            new Promise<AccountReconcileResult>((resolve) => {
              finishCheck = resolve;
            })
        )
      } satisfies NotificationRouteRuntimeValue;
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy());
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledTimes(1);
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
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(runtime.openAccountSurface).not.toHaveBeenCalled();
      } else {
        expect(fetcher).toHaveBeenCalledTimes(1);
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
    }
  );

  it.each(['login-expired', 'verification-required'] as const)(
    'opens the requested account surface for %s instead of repeating the notification read',
    async (kind) => {
      appQueryClient.clear();
      const listAllPage = jest.fn(async () => ({
        qualities: {},
        items: [notification],
        errors: { linuxdo: { kind, message: '需要恢复账号' } },
        nextCursors: { nodeseek: null, linuxdo: null },
        hasMore: false
      }));
      const gateway = { listAllPage, listPage: jest.fn() } as unknown as NotificationRouteRuntimeValue['gateway'];
      const openAccountSurface = jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(async () => undefined);
      const runtime = {
        ...routeRuntime(gateway),
        activeSources: ['nodeseek', 'linuxdo'],
        identityKeys: { nodeseek: 'nodeseek:new-account', linuxdo: 'linuxdo:user' },
        identitySignature: 'linuxdo:user|nodeseek:new-account',
        openAccountSurface
      } as NotificationRouteRuntimeValue;
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      const label = `${kind === 'verification-required' ? '去验证' : '去登录'} linux.do`;
      await waitFor(() => expect(view.getByRole('button', { name: label })).toBeTruthy());
      expect(openAccountSurface).not.toHaveBeenCalled();
      await fireEvent.press(view.getByRole('button', { name: label }));
      expect(openAccountSurface).toHaveBeenCalledWith(
        'linuxdo',
        '需要恢复账号',
        kind === 'verification-required' ? expect.objectContaining({ resume: expect.any(Function) }) : undefined
      );
      expect(gateway.listPage).not.toHaveBeenCalled();
      expect(listAllPage).toHaveBeenCalledTimes(1);
      expect(view.getByText('旧账号消息')).toBeTruthy();
    }
  );

  it('falls back to All without mounting a source reader when a route parameter is disabled', async () => {
    appQueryClient.clear();
    const gateway = {
      getCategories: jest.fn(),
      listAllPage: jest.fn(),
      listPage: jest.fn(),
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: [],
      enabledNotificationSources: []
    } as NotificationRouteRuntimeValue;

    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    expect(view.getByTestId('notification-source-all').props.accessibilityState.selected).toBe(true);
    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(gateway.getCategories).not.toHaveBeenCalled();
    expect(gateway.listAllPage).not.toHaveBeenCalled();
    expect(gateway.listPage).not.toHaveBeenCalled();
  });

  it('aborts a selected source reader and returns to All when that source is disabled', async () => {
    appQueryClient.clear();
    let categorySignal: AbortSignal | undefined;
    const gateway = {
      getCategories: jest.fn((_source: string, _identityKey: string, signal: AbortSignal) => {
        categorySignal = signal;
        return new Promise<never>(() => undefined);
      }),
      listAllPage: jest.fn(),
      listPage: jest.fn(),
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    let runtime = routeRuntime(gateway);
    const screen = () => (
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );
    const view = await render(screen(), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(categorySignal).toBeDefined());

    runtime = { ...runtime, activeSources: [], enabledNotificationSources: [] };
    await act(async () => view.rerender(screen()));

    await waitFor(() => expect(categorySignal?.aborted).toBe(true));
    expect(view.getByTestId('notification-source-all').props.accessibilityState.selected).toBe(true);
    expect(view.queryByTestId('notification-source-nodeseek')).toBeNull();
  });

  it('settles an empty aggregate list without waiting for the disabled category query', async () => {
    appQueryClient.clear();
    const getCategories = jest.fn();
    const gateway = {
      getCategories,
      listAllPage: jest.fn(async () => ({
        qualities: {},
        items: [],
        pages: {},
        errors: {},
        nextCursors: { nodeseek: null },
        hasMore: false
      })),
      listPage: jest.fn(),
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];

    const view = await render(
      <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByText('暂无消息')).toBeTruthy());
    expect(view.queryByText('正在读取消息')).toBeNull();
    expect(getCategories).not.toHaveBeenCalled();
  });

  it('waits for category discovery when a selected source recovers before its first categories resolve', async () => {
    appQueryClient.clear();
    const pending = Promise.withResolvers<{ id: string; label: string }[]>();
    const getCategories = jest.fn(() => pending.promise);
    const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () => ({
      quality: 'complete' as const,
      items: [],
      cursor: null,
      hasMore: false
    }));
    const gateway = { getCategories, listPage } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = routeRuntime(gateway);
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(1));
      await act(async () => {
        mockListNavigationProps.onRetrySource('nodeseek');
      });
      expect(listPage).not.toHaveBeenCalled();
      await act(async () => pending.resolve([{ id: 'all', label: '全部' }]));
      await waitFor(() =>
        expect(listPage).toHaveBeenCalledWith('nodeseek', expect.objectContaining({ categoryId: 'all' }))
      );
      expect(getCategories).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve([]);
      await view.unmount();
    }
  });

  it('retries category discovery before reading a selected source list', async () => {
    appQueryClient.clear();
    const getCategories = jest
      .fn<() => Promise<{ id: string; label: string }[]>>()
      .mockRejectedValueOnce(new Error('分类读取失败'))
      .mockResolvedValueOnce([{ id: 'all', label: '全部' }]);
    const listPage = jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }));
    const gateway = {
      getCategories,
      listAllPage: jest.fn(),
      listPage,
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];

    const view = await render(
      <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByRole('button', { name: '重试 NodeSeek' })).toBeTruthy());
    expect(view.queryByText('正在读取消息')).toBeNull();
    expect(listPage).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
    await waitFor(() => expect(view.getByTestId('notification-category-all')).toBeTruthy());
    await waitFor(() => expect(listPage).toHaveBeenCalledTimes(1));
    expect(getCategories).toHaveBeenCalledTimes(2);
  });

  it('keeps cached messages in every commit when switching to a source default category', async () => {
    appQueryClient.clear();
    const cachedMessages = {
      all: { ...notification, id: 'reply:aggregate', title: '聚合列表里的回复' },
      nodeseek: { ...notification, id: 'reply:nodeseek', title: 'NodeSeek 列表里的回复' },
      linuxdo: { ...notification, source: 'linuxdo', id: 'reply:linuxdo', title: 'linux.do 列表里的回复' }
    } satisfies Record<'all' | 'nodeseek' | 'linuxdo', ForumNotification>;
    const gateway = {
      getCategories: jest.fn(),
      listAllPage: jest.fn(async () => ({
        qualities: {},
        items: [cachedMessages.all],
        pages: {},
        errors: {},
        nextCursors: {},
        hasMore: false
      })),
      listPage: jest.fn(async (source: 'nodeseek' | 'linuxdo') => ({
        quality: 'complete',
        items: [cachedMessages[source]],
        cursor: null,
        hasMore: false
      })),
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['nodeseek', 'linuxdo'],
      identityKeys: { nodeseek: 'nodeseek:new-account', linuxdo: 'linuxdo:user' },
      identitySignature: 'linuxdo:user|nodeseek:new-account'
    } satisfies NotificationRouteRuntimeValue;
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
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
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
      await view.unmount();
    }
  });

  it('scopes list queries by category and consumes repeated site intents without losing manual site changes', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    appQueryClient.clear();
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
    const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () => ({
      quality: 'complete' as const,
      items: [],
      cursor: null,
      hasMore: false
    }));
    const gateway = {
      getCategories,
      listAllPage: jest.fn(),
      listPage,
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn(),
      replyToConversation: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['nodeseek', 'linuxdo'] as const,
      identityKeys: { nodeseek: 'nodeseek:new-account', linuxdo: 'linuxdo:user' },
      identitySignature: 'linuxdo:user|nodeseek:new-account'
    } as NotificationRouteRuntimeValue;
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer ref={navigation}>
          <FocusTestStack.Navigator>
            <FocusTestStack.Screen name="notifications" initialParams={{ source: 'nodeseek' }}>
              {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
            </FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByTestId('notification-category-messages')).toBeTruthy());
    await waitFor(() => expect(navigation.getCurrentRoute()?.params).toEqual({ source: undefined }));
    await fireEvent.press(view.getByTestId('notification-category-messages'));
    await waitFor(() =>
      expect(listPage).toHaveBeenLastCalledWith('nodeseek', expect.objectContaining({ categoryId: 'messages' }))
    );
    const callsBeforeReselecting = listPage.mock.calls.length;
    await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
    await fireEvent.press(view.getByTestId('notification-category-messages'));
    expect(view.getByTestId('notification-category-messages').props.accessibilityState.selected).toBe(true);
    expect(listPage).toHaveBeenCalledTimes(callsBeforeReselecting);
    await fireEvent.press(view.getByTestId('notification-source-linuxdo'));
    await waitFor(() => expect(view.getByTestId('notification-category-replies')).toBeTruthy());
    expect(listPage).toHaveBeenLastCalledWith('linuxdo', expect.objectContaining({ categoryId: 'recent' }));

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
  });

  it('retries missing message categories on pull before fetching a single-source list', async () => {
    appQueryClient.clear();
    let serviceAvailable = false;
    const getCategories = jest.fn(async () => {
      if (!serviceAvailable) throw new Error('分类暂时无法读取');
      return [{ id: 'all', label: '全部消息' }];
    });
    const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () => ({
      quality: 'complete',
      items: [],
      cursor: null,
      hasMore: false
    }));
    const runtime = routeRuntime({ getCategories, listPage } as unknown as NotificationRouteRuntimeValue['gateway']);
    const view = await renderSourceNotifications(runtime, 'nodeseek');
    try {
      await waitFor(() => expect(view.getByText('分类暂时无法读取')).toBeTruthy());
      serviceAvailable = true;
      await fireEvent.press(view.getByTestId('notification-list-refresh'));
      await waitFor(() =>
        expect(listPage).toHaveBeenCalledWith('nodeseek', expect.objectContaining({ categoryId: 'all' }))
      );
      expect(listPage).not.toHaveBeenCalledWith('nodeseek', expect.objectContaining({ categoryId: '' }));
    } finally {
      await view.unmount();
    }
  });

  it('offers the source cleanup retry instead of waiting for account verification', async () => {
    const runtime = routeRuntime({} as NotificationRouteRuntimeValue['gateway']);
    runtime.activeSources = [];
    const retry = jest.fn(async () => {});
    runtime.sourceCleanupFailures = { nodeseek: { message: '无法撤销之前的系统通知，请重试。', retry } };
    const view = await renderSourceNotifications(runtime, 'nodeseek');
    try {
      expect(view.getByText('无法撤销之前的系统通知，请重试。')).toBeTruthy();
      expect(view.queryByText('账号确认中')).toBeNull();
      await fireEvent.press(view.getByLabelText('重试 NodeSeek'));
      expect(retry).toHaveBeenCalledTimes(1);
      expect(runtime.reconcileAccountStatus).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it.each(['ordinary', 'challenge'] as const)(
    'reports a mark-all %s failure while snapshot reconciliation is pending',
    async (kind) => {
      appQueryClient.clear();
      const pending = Promise.withResolvers<void>();
      const error = Object.assign(
        new Error('mark failed'),
        kind === 'challenge' ? { source: 'linuxdo', reason: 'cloudflare' } : {}
      );
      const gateway = {
        getCategories: jest.fn(async () => [{ id: 'all', label: '全部消息' }]),
        listPage: jest.fn(async () => ({ quality: 'complete', items: [], cursor: null, hasMore: false })),
        markAllRead: jest.fn(async () => {
          throw error;
        })
      } as unknown as NotificationRouteRuntimeValue['gateway'];
      const runtime = routeRuntime(gateway);
      runtime.activeSources = ['linuxdo'];
      runtime.identityKeys = { linuxdo: 'linuxdo:fixture' };
      runtime.refreshSnapshots = jest.fn(async (target) => {
        if (target) await pending.promise;
        return [];
      });
      const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        buttons?.find((button) => button.text === '确认')?.onPress?.();
      });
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
        await view.unmount();
      }
    }
  );

  it.each(['source', 'category', 'unread', 'focus'] as const)(
    'does not send from a mark-all confirmation opened before a change of %s',
    async (scope) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      appQueryClient.clear();
      const posts = jest.fn(async () => new Response(JSON.stringify({ success: true })));
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          nodeseek: {
            ...notificationAdapters.nodeseek,
            getCategories: async () => [
              { id: 'all', label: '全部消息' },
              { id: 'replies', label: '回复' }
            ],
            listPage: async () => ({ quality: 'complete', items: [notification], cursor: null, hasMore: false })
          }
        },
        privateAccessAllowed: () => true,
        sourceAllowed: () => true,
        readAccess: () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account', fetcher: posts })
      });
      const runtime = routeRuntime(gateway);
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      let confirm: AlertButton['onPress'];
      const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        confirm = buttons?.find((button) => button.text === '确认')?.onPress;
      });
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator>
              <FocusTestStack.Screen name="notifications" initialParams={{ source: 'nodeseek' }}>
                {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(view.getByText('全部已读')).toBeTruthy());
        const queuedMarkAll = mockListNavigationProps.onMarkAll;
        await fireEvent.press(view.getByText('全部已读'));
        expect(confirm).toBeDefined();
        const previousConfirm = confirm!;
        if (scope === 'source') {
          await fireEvent.press(view.getByTestId('notification-source-all'));
          await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
        } else if (scope === 'category') {
          await fireEvent.press(view.getByTestId('notification-category-replies'));
          await fireEvent.press(view.getByTestId('notification-category-all'));
        } else if (scope === 'unread') {
          await fireEvent(view.getByLabelText('只看未读'), 'valueChange', true);
        } else {
          await act(async () => navigation.navigate('Other'));
          await act(async () => navigation.goBack());
        }
        await act(async () => previousConfirm());
        expect(posts).not.toHaveBeenCalled();
        await act(async () => queuedMarkAll());
        expect(alert).toHaveBeenCalledTimes(1);
        await fireEvent.press(view.getByText('全部已读'));
        expect(alert.mock.calls.at(-1)?.[1]).toContain('NodeSeek');
        await act(async () => confirm?.());
        await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('已按原站状态标记全部已读'));
        expect(posts).toHaveBeenCalledTimes(3);
      } finally {
        alert.mockRestore();
        await view.unmount();
      }
    }
  );

  it('reopens mark-all confirmation after Android dismiss without letting stale callbacks cancel or double-submit', async () => {
    appQueryClient.clear();
    const pendingPost = Promise.withResolvers<void>();
    const posts = jest.fn<Fetcher>(async (_url, init) => {
      if (init?.method?.toUpperCase() === 'POST') await pendingPost.promise;
      return new Response(JSON.stringify({ success: true, data: [] }));
    });
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        nodeseek: {
          ...notificationAdapters.nodeseek,
          getCategories: async () => [
            { id: 'all', label: '全部消息' },
            { id: 'replies', label: '回复' }
          ],
          listPage: async () => ({ quality: 'complete', items: [notification], cursor: null, hasMore: false })
        }
      },
      readAccess: () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account', fetcher: posts }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const markAllSpy = jest.spyOn(gateway, 'markAllRead');
    const runtime = routeRuntime(gateway);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <FocusTestStack.Navigator>
            <FocusTestStack.Screen name="notifications" initialParams={{ source: 'nodeseek' }}>
              {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
            </FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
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
      await act(async () => {
        pendingPost.resolve();
      });
      await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('已按原站状态标记全部已读'));
      expect(markAllSpy).toHaveBeenCalledTimes(1);
      expect(posts).toHaveBeenCalledTimes(3);
    } finally {
      pendingPost.resolve();
      alert.mockRestore();
      await view.unmount();
    }
  });

  it.each(['source', 'category', 'unread', 'focus'] as const)(
    'releases mark-all busy on a change of %s and ignores the old settlement',
    async (scope) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      appQueryClient.clear();
      const pending = Promise.withResolvers<NotificationMarkResult>();
      const nextPending = Promise.withResolvers<NotificationMarkResult>();
      let oldSignal: AbortSignal | undefined;
      let attempts = 0;
      const markAllRead = jest.fn<NotificationRouteRuntimeValue['gateway']['markAllRead']>(
        async (_source, _identityKey, signal) => {
          attempts += 1;
          if (attempts === 1) oldSignal = signal;
          return attempts === 1 ? pending.promise : nextPending.promise;
        }
      );
      const gateway = {
        getCategories: jest.fn(async () => [
          { id: 'all', label: '全部消息' },
          { id: 'replies', label: '回复' }
        ]),
        listPage: jest.fn(async () => ({ quality: 'complete', items: [notification], cursor: null, hasMore: false })),
        listAllPage: jest.fn(async () => ({ items: [notification], errors: {}, nextCursors: {}, hasMore: false })),
        markAllRead
      } as unknown as NotificationRouteRuntimeValue['gateway'];
      const runtime = routeRuntime(gateway);
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        const confirm = buttons?.find((button) => button.text === '确认')?.onPress;
        confirm?.();
        confirm?.();
      });
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator>
              <FocusTestStack.Screen name="notifications" initialParams={{ source: 'nodeseek' }}>
                {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(view.getByText('全部已读')).toBeTruthy());
        await fireEvent.press(view.getByText('全部已读'));
        await waitFor(() => expect(view.getByTestId('notification-mark-all').props.accessibilityState.busy).toBe(true));
        expect(markAllRead).toHaveBeenCalledTimes(1);
        if (scope === 'source') {
          await fireEvent.press(view.getByTestId('notification-source-all'));
          await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
        } else if (scope === 'category') {
          await fireEvent.press(view.getByTestId('notification-category-replies'));
          await fireEvent.press(view.getByTestId('notification-category-all'));
        } else if (scope === 'unread') {
          await fireEvent(view.getByLabelText('只看未读'), 'valueChange', true);
        } else {
          await act(async () => navigation.navigate('Other'));
          await act(async () => navigation.goBack());
        }
        expect(oldSignal?.aborted).toBe(true);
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
        alert.mockRestore();
        await view.unmount();
      }
    }
  );

  it.each<[source: 'all' | 'nodeseek', refreshKind: 'none' | 'background' | 'manual']>([
    ['all', 'none'],
    ['nodeseek', 'none'],
    ['all', 'background'],
    ['nodeseek', 'background'],
    ['all', 'manual'],
    ['nodeseek', 'manual']
  ])(
    'keeps refresh and repeated end callbacks from racing for %s with refresh kind %s',
    async (source, refreshKind) => {
      appQueryClient.clear();
      const refreshStarted = Promise.withResolvers<void>();
      const refreshPage = Promise.withResolvers<NotificationPage>();
      const next = Promise.withResolvers<NotificationPage>();
      const nextStarted = Promise.withResolvers<void>();
      const signals: (AbortSignal | undefined)[] = [];
      const nextItem = { ...notification, id: 'reply:next-page', title: '下一页消息' };
      const firstPage: NotificationPage = { quality: 'complete', items: [notification], cursor: 'next', hasMore: true };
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
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          nodeseek: {
            ...notificationAdapters.nodeseek,
            getCategories: async () => [{ id: 'replies', label: '回复' }],
            listPage
          }
        },
        privateAccessAllowed: () => true,
        sourceAllowed: () => true,
        readAccess: async () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account' })
      });
      const view = await render(
        <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: source === 'all' ? undefined : { source } }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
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
              queryKey: forumQueryKeys.notificationList({
                source,
                categoryId: source === 'all' ? null : 'replies',
                identityKey: 'nodeseek:new-account',
                unreadOnly: false
              }),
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
            expect(
              appQueryClient.getQueryState(
                forumQueryKeys.notificationList({
                  source,
                  categoryId: source === 'all' ? null : 'replies',
                  identityKey: 'nodeseek:new-account',
                  unreadOnly: false
                })
              )?.fetchStatus
            ).toBe('idle')
          );
        }
        await act(async () => {
          reachEnd();
          await nextStarted.promise;
          expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual(expectedCursors);
          // A second native callback can arrive before React commits fetchingMore.
          reachEnd();
          next.resolve({ quality: 'complete', items: [nextItem], cursor: null, hasMore: false });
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
          next.resolve({ quality: 'complete', items: [nextItem], cursor: null, hasMore: false });
        });
        await view.unmount();
      }
    }
  );

  it.each(['all', 'nodeseek'] as const)(
    'waits for the visible %s page to commit before a repeated end callback advances again',
    async (source) => {
      appQueryClient.clear();
      const secondItem = { ...notification, id: 'reply:second', title: '第二页消息' };
      const thirdItem = { ...notification, id: 'reply:third', title: '第三页消息' };
      const listPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => ({
        quality: 'complete',
        items: [cursor === 'next' ? secondItem : cursor === 'last' ? thirdItem : notification],
        cursor: cursor === 'next' ? 'last' : cursor === 'last' ? null : 'next',
        hasMore: cursor !== 'last'
      }));
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          nodeseek: {
            ...notificationAdapters.nodeseek,
            getCategories: async () => [{ id: 'replies', label: '回复' }],
            listPage
          }
        },
        privateAccessAllowed: () => true,
        sourceAllowed: () => true,
        readAccess: async () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account' })
      });
      const queryKey = forumQueryKeys.notificationList({
        source,
        categoryId: source === 'all' ? null : 'replies',
        identityKey: 'nodeseek:new-account',
        unreadOnly: false
      });
      const view = await render(
        <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: source === 'all' ? undefined : { source } }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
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
        expect(listPage.mock.calls.map(([options]) => options.cursor)).toEqual([undefined, 'next', 'last']);
      } finally {
        unsubscribe();
        notifyManager.setScheduler(defaultScheduler);
        await act(async () => {
          notifications.splice(0).forEach((notify) => notify());
          await appQueryClient.cancelQueries();
        });
        await view.unmount();
      }
    }
  );

  it.each(['all', 'nodeseek'] as const)(
    'polls one page in %s but leaves loaded history to explicit refresh',
    async (source) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      appQueryClient.clear();
      focusManager.setFocused(true);
      const listPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => ({
        quality: 'complete',
        items: [{ ...notification, id: cursor ? 'history' : 'recent', title: cursor ? '历史消息' : '最新消息' }],
        cursor: cursor ? null : 'next',
        hasMore: !cursor
      }));
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          nodeseek: {
            ...notificationAdapters.nodeseek,
            getCategories: async () => [{ id: 'all', label: '全部' }],
            listPage
          }
        },
        privateAccessAllowed: () => true,
        sourceAllowed: () => true,
        readAccess: () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account' })
      });
      const view = await render(
        <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: source === 'all' ? undefined : { source } }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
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
        expect(view.getByText('最新消息')).toBeTruthy();
        expect(view.getByText('历史消息')).toBeTruthy();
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
      appQueryClient.clear();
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
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          nodeseek: {
            ...notificationAdapters.nodeseek,
            getCategories: async () => [{ id: 'all', label: '全部' }],
            listPage
          },
          linuxdo: { ...notificationAdapters.linuxdo, listPage: otherListPage }
        },
        privateAccessAllowed: () => true,
        sourceAllowed: () => true,
        readAccess: (candidate) => ({ identityKey: `${candidate}:new-account`, userId: 'new-account' })
      });
      const runtime: NotificationRouteRuntimeValue = {
        ...routeRuntime(gateway),
        activeSources: source === 'all' ? ['nodeseek', 'linuxdo'] : ['nodeseek'],
        identityKeys: { nodeseek: 'nodeseek:new-account', linuxdo: 'linuxdo:new-account' },
        identitySignature: source === 'all' ? 'linuxdo:new-account|nodeseek:new-account' : 'nodeseek:new-account'
      };
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: source === 'all' ? undefined : { source } }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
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
      } finally {
        await view.unmount();
      }
    }
  );

  it('continues category pagination when an earlier source page has no matching rows', async () => {
    appQueryClient.clear();
    const listPage = jest
      .fn<
        (
          _source?: string,
          _options?: unknown
        ) => Promise<{
          quality: 'complete';
          items: ForumNotification[];
          cursor: string | null;
          hasMore: boolean;
        }>
      >()
      .mockResolvedValueOnce({ quality: 'complete' as const, items: [], cursor: '30', hasMore: true })
      .mockResolvedValueOnce({ quality: 'complete' as const, items: [notification], cursor: null, hasMore: false });
    const gateway = {
      getCategories: jest.fn(async () => [{ id: 'replies', label: '回复' }]),
      listAllPage: jest.fn(),
      listPage,
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];

    const view = await render(
      <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(listPage).toHaveBeenLastCalledWith('nodeseek', expect.objectContaining({ cursor: '30' }));
  });

  it('stops after three empty category pages and fetches another only on request', async () => {
    appQueryClient.clear();
    const listPage = jest.fn(async (_source: string, options: { cursor?: string }) => {
      const page = Number(options.cursor ?? 1);
      return {
        quality: 'complete' as const,
        items: page === 4 ? [notification] : [],
        cursor: page === 4 ? null : String(page + 1),
        hasMore: page < 4
      };
    });
    const gateway = {
      getCategories: async () => [{ id: 'reply', label: '回复' }],
      listPage
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const view = await renderSourceNotifications(routeRuntime(gateway), 'nodeseek');
    await waitFor(() => expect(listPage.mock.calls.length).toBeGreaterThanOrEqual(3));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(listPage).toHaveBeenCalledTimes(3);
    expect(view.getByText('当前页没有匹配消息')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '继续加载消息' }));
    expect(await view.findByText('旧账号消息')).toBeTruthy();
    expect(listPage).toHaveBeenCalledTimes(4);
  });

  it('does not replay an empty-page continuation when the App goes to the background', async () => {
    const listPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
      if (!cursor) return { quality: 'complete', items: [], cursor: '30', hasMore: true };
      return new Promise(() => {});
    });
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        nodeseek: {
          ...notificationAdapters.nodeseek,
          getCategories: async () => [{ id: 'all', label: '全部' }],
          listPage
        }
      },
      privateAccessAllowed: () => true,
      sourceAllowed: () => true,
      readAccess: () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account' })
    });
    focusManager.setFocused(true);
    const view = await render(
      <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(listPage).toHaveBeenCalledTimes(2));
      await act(async () => focusManager.setFocused(false));
      expect(listPage.mock.calls[1]?.[0].signal?.aborted).toBe(true);
      await fireEvent.press(view.getByTestId('notification-list-end'));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(listPage).toHaveBeenCalledTimes(2);
    } finally {
      await view.unmount();
      focusManager.setFocused(true);
    }
  });

  it('resumes the first notification list read after App background canceled it', async () => {
    appQueryClient.clear();
    focusManager.setFocused(true);
    const pending = Promise.withResolvers<NotificationPage>();
    const page: NotificationPage = { quality: 'complete', items: [notification], cursor: null, hasMore: false };
    const listPage = jest
      .fn<NotificationAdapter['listPage']>(async () => page)
      .mockImplementationOnce(() => pending.promise);
    const gateway = createNotificationGateway({
      adapters: { ...notificationAdapters, nodeseek: { ...notificationAdapters.nodeseek, listPage } },
      privateAccessAllowed: () => true,
      sourceAllowed: () => true,
      readAccess: () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account' })
    });
    const view = await render(
      <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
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
    appQueryClient.clear();
    focusManager.setFocused(true);
    const pending = Promise.withResolvers<Response>();
    const fetcher = jest.fn<Fetcher>(async () => new Response('{}')).mockImplementationOnce(() => pending.promise);
    const requestAccountRecheck = jest.fn(async () => true);
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        linuxdo: {
          ...notificationAdapters.linuxdo,
          listPage: async () => ({ quality: 'complete', items: [], cursor: null, hasMore: false })
        }
      },
      readAccess: () => ({ identityKey: 'linuxdo:42', userId: '42', username: 'test-user', fetcher }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true,
      requestAccountRecheck
    });
    const runtime = routeRuntime(gateway);
    runtime.activeSources = ['linuxdo'];
    runtime.identityKeys = { linuxdo: 'linuxdo:42' };
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'linuxdo' } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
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

  it.each(['all', 'nodeseek'] as const)(
    'aborts the current %s notification read when another route opens',
    async (source) => {
      appQueryClient.clear();
      let observed: AbortSignal | undefined;
      const gateway = {
        listAllPage: ({ signal }: { signal: AbortSignal }) => {
          if (source === 'all') observed = signal;
          return new Promise(() => {});
        },
        getCategories: (_site: string, _identity: string, signal: AbortSignal) => {
          observed = signal;
          return new Promise(() => {});
        }
      } as unknown as NotificationRouteRuntimeValue['gateway'];
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      await render(
        <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator>
              <FocusTestStack.Screen
                name="notifications"
                initialParams={{ source: source === 'all' ? undefined : source }}
              >
                {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route as never} />}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() => expect(observed).toBeDefined());
      await act(async () => navigation.navigate('Other'));
      expect(observed?.aborted).toBe(true);
    }
  );

  it('stops the mounted notification list from reading after it loses focus', async () => {
    appQueryClient.clear();
    const listAllPage = jest.fn(async () => ({
      qualities: {},
      items: [notification],
      pages: {},
      errors: {},
      nextCursors: { nodeseek: 'next' },
      hasMore: true
    }));
    const gateway = {
      listAllPage,
      listPage: jest.fn(),
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = routeRuntime(gateway);
    const navigationRef = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer ref={navigationRef}>
          <FocusTestStack.Navigator>
            <FocusTestStack.Screen name="notifications">
              {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route as never} />}
            </FocusTestStack.Screen>
            <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(listAllPage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
    const lateEnd = view.getByTestId('notification-list-end').props.onPress;
    const lateRefresh = view.getByTestId('notification-list-refresh').props.onPress;

    await act(async () => navigationRef.navigate('Other'));
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Other'));
    await act(async () => {
      lateEnd();
      lateRefresh();
    });
    await appQueryClient.refetchQueries({
      queryKey: forumQueryKeys.notificationList({
        source: 'all',
        identityKey: runtime.identitySignature,
        unreadOnly: false
      })
    });

    expect(listAllPage).toHaveBeenCalledTimes(1);
  });

  it.each(['notification-list-end', 'notification-list-refresh'])(
    'ignores a queued %s when another source takes over the list',
    async (testId) => {
      appQueryClient.clear();
      const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () => ({
        quality: 'complete',
        items: [notification],
        cursor: 'next',
        hasMore: true
      }));
      const gateway = {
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
      } as unknown as NotificationRouteRuntimeValue['gateway'];
      const view = await render(
        <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications' }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
        const oldEvent = view.getByTestId(testId).props.onPress;
        expect(oldEvent).toBeDefined();
        await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
        await waitFor(() => expect(listPage).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
        await act(async () => oldEvent());
        expect(listPage).toHaveBeenCalledTimes(1);
        await fireEvent.press(view.getByTestId(testId));
        await waitFor(() => expect(listPage).toHaveBeenCalledTimes(2));
      } finally {
        await view.unmount();
      }
    }
  );

  it.each(['source', 'focus'])('rejects a site retry queued before a change of %s', async (change) => {
    appQueryClient.clear();
    const gateway = {
      getCategories: jest.fn(async () => [{ id: 'all', label: '全部' }]),
      listAllPage: jest.fn(async () => ({
        qualities: {},
        items: [notification],
        pages: {},
        errors: { nodeseek: sourceErrorFromUnknown('nodeseek', new Error('暂时无法读取')) },
        nextCursors: {},
        hasMore: false
      })),
      listPage: jest.fn(async () => ({ quality: 'complete', items: [notification], cursor: null, hasMore: false }))
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = routeRuntime(gateway);
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer ref={navigation}>
          <FocusTestStack.Navigator>
            <FocusTestStack.Screen name="notifications">
              {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
            </FocusTestStack.Screen>
            <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    try {
      await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
      const queuedRetry = mockListNavigationProps.onRetrySource;
      if (change === 'source') await fireEvent.press(view.getByTestId('notification-source-nodeseek'));
      else await act(async () => navigation.navigate('Other'));
      await act(async () => queuedRetry('nodeseek'));
      expect(runtime.reconcileAccountStatus).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it('stops its account retry sequence when the first check completes after leaving messages', async () => {
    appQueryClient.clear();
    const runtime = routeRuntime({} as NotificationRouteRuntimeValue['gateway']);
    runtime.activeSources = [];
    runtime.enabledNotificationSources = ['nodeseek', 'linuxdo'];
    runtime.sessions.nodeseek = { ...runtime.sessions.nodeseek, identityTrust: 'unknown' };
    runtime.sessions.linuxdo = { ...runtime.sessions.linuxdo, identityTrust: 'unknown' };
    const first = Promise.withResolvers<AccountReconcileResult>();
    jest
      .mocked(runtime.reconcileAccountStatus)
      .mockResolvedValue({ status: 'stale' })
      .mockReturnValueOnce(first.promise);
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer ref={navigation}>
          <FocusTestStack.Navigator>
            <FocusTestStack.Screen name="notifications">
              {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
            </FocusTestStack.Screen>
            <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    try {
      await fireEvent.press(view.getByText('重试账号核对'));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
      await act(async () => navigation.navigate('Other'));
      await act(async () => first.resolve({ status: 'stale' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
    } finally {
      first.resolve({ status: 'stale' });
      await view.unmount();
    }
  });

  it.each(['storage', 'source'] as const)(
    'does not continue empty pages or late refresh callbacks while %s access is unavailable',
    async (blockedBy) => {
      appQueryClient.clear();
      const pending = Promise.withResolvers<NotificationPage>();
      const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () => pending.promise);
      const gateway = {
        getCategories: jest.fn(async () => [{ id: 'replies', label: '回复' }]),
        listPage
      } as unknown as NotificationRouteRuntimeValue['gateway'];
      const runtime = routeRuntime(gateway);
      const tree = (value = runtime) => (
        <NotificationRouteRuntimeProvider value={value}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
      const view = await render(tree(), { wrapper: QueryTestWrapper });
      try {
        await waitFor(() => expect(listPage).toHaveBeenCalledTimes(1));
        const lateRefresh = view.getByTestId('notification-list-refresh').props.onPress;
        await view.rerender(
          tree({ ...runtime, ...(blockedBy === 'storage' ? { ready: false } : { activeSources: [] }) })
        );
        await act(async () => {
          pending.resolve({ quality: 'complete', items: [], cursor: 'next', hasMore: true });
        });
        await act(async () => {
          lateRefresh();
        });
        expect(listPage).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => pending.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false }));
        await view.unmount();
      }
    }
  );

  it('retries only the selected unknown account without starting a notification request', async () => {
    appQueryClient.clear();
    const gateway = {
      listAllPage: jest.fn(),
      listPage: jest.fn(),
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = routeRuntime(gateway);
    runtime.sessions.yaohuo = { ...runtime.sessions.yaohuo, identityTrust: 'unknown' };
    runtime.identityKeys.yaohuo = 'yaohuo:known-account';

    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: { source: 'yaohuo' } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    expect(view.getByText('账号状态暂不可确认')).toBeTruthy();
    expect(view.queryByText('账号尚未就绪')).toBeNull();
    expect(view.queryByText(/请先登录/)).toBeNull();
    await fireEvent.press(view.getByText('重试账号核对'));
    expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
    expect(runtime.reconcileAccountStatus).toHaveBeenCalledWith('yaohuo');
    expect(gateway.listPage).not.toHaveBeenCalled();
  });

  it('presents an all-source unknown identity state without claiming the user is logged out', async () => {
    appQueryClient.clear();
    const gateway = {
      getCategories: jest.fn(),
      listAllPage: jest.fn(),
      listPage: jest.fn(),
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = routeRuntime(gateway);
    runtime.activeSources = [];
    for (const source of runtime.enabledNotificationSources) {
      runtime.sessions[source] = { ...runtime.sessions[source], identityTrust: 'unknown' };
      runtime.identityKeys[source] = `${source}:known-account`;
    }

    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    expect(view.getByText('账号状态暂不可确认')).toBeTruthy();
    await fireEvent.press(view.getByText('重试账号核对'));
    expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(notificationSources.length);
    for (const candidate of notificationSources) {
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledWith(candidate);
    }
    expect(view.queryByText(/登录任一|请先登录/)).toBeNull();
    expect(gateway.getCategories).not.toHaveBeenCalled();
    expect(gateway.listAllPage).not.toHaveBeenCalled();
    expect(gateway.listPage).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'keeps an unknown account distinct from a guest when another site is readable: %s',
    async (readable) => {
      appQueryClient.clear();
      const listAllPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listAllPage']>(async () => ({
        items: [notification],
        errors: {},
        qualities: {},
        nextCursors: { nodeseek: null },
        hasMore: false
      }));
      const gateway = { listAllPage, listPage: jest.fn() } as unknown as NotificationRouteRuntimeValue['gateway'];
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
        runtime.enabledNotificationSources = ['linuxdo', 'yaohuo'];
      }
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      if (readable) {
        expect(await view.findByText(notification.title)).toBeTruthy();
        expect(listAllPage).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }));
      } else expect(listAllPage).not.toHaveBeenCalled();
      expect(view.queryByRole('button', { name: '去登录 linux.do' })).toBeNull();
      await fireEvent.press(view.getByRole('button', { name: '重试账号核对 linux.do' }));
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledWith('linuxdo');
      expect(runtime.openAccountSurface).not.toHaveBeenCalled();
      expect(gateway.listPage).not.toHaveBeenCalled();
      await fireEvent.press(view.getByRole('button', { name: '去登录 妖火' }));
      expect(runtime.openAccountSurface).toHaveBeenCalledWith('yaohuo', '请登录并确认账号身份。');
    }
  );

  it.each([false, true])(
    'loads newly confirmed sources into the same active aggregate during refetch %s',
    async (refetching) => {
      appQueryClient.clear();
      const check = Promise.withResolvers<AccountReconcileResult>();
      const release = Promise.withResolvers<void>();
      let hold = false;
      const listAllPage = jest.fn(async () => {
        if (hold) await release.promise;
        return {
          items: [notification],
          errors: {},
          qualities: {},
          nextCursors: { nodeseek: null },
          hasMore: false
        };
      });
      const listPage = jest.fn(async (source: 'linuxdo' | 'yaohuo') => ({
        quality: 'complete',
        items: [{ ...notification, source, id: source, title: source + ' 新消息' }],
        cursor: null,
        hasMore: false
      }));
      const runtime = routeRuntime({ listAllPage, listPage } as unknown as NotificationRouteRuntimeValue['gateway']);
      runtime.identityKeys.linuxdo = 'linuxdo:alice';
      runtime.identityKeys.yaohuo = 'yaohuo:7';
      runtime.sessions.linuxdo = { ...runtime.sessions.linuxdo, identityTrust: 'unknown' };
      runtime.sessions.yaohuo = { ...runtime.sessions.yaohuo, identityTrust: 'unknown' };
      runtime.reconcileAccountStatus = jest.fn(() => check.promise);
      const tree = (value: NotificationRouteRuntimeValue) => (
        <NotificationRouteRuntimeProvider value={value}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
      const view = await render(tree(runtime), { wrapper: QueryTestWrapper });
      expect(await view.findByText(notification.title)).toBeTruthy();
      let refresh: Promise<void> | undefined;
      if (refetching) {
        hold = true;
        await act(async () => {
          refresh = appQueryClient.refetchQueries({
            queryKey: forumQueryKeys.notificationList({
              source: 'all',
              identityKey: runtime.identitySignature,
              unreadOnly: false
            }),
            exact: true
          });
        });
        expect(listAllPage).toHaveBeenCalledTimes(2);
      }
      await fireEvent.press(view.getByRole('button', { name: '重试账号核对 linux.do' }));
      await act(async () => {
        check.resolve({ status: 'same', session: createSiteSessionStates().linuxdo });
      });
      await fireEvent.press(view.getByRole('button', { name: '重试账号核对 妖火' }));
      await view.rerender(
        tree({
          ...runtime,
          activeSources: ['nodeseek', 'linuxdo', 'yaohuo'],
          sessions: {
            ...runtime.sessions,
            linuxdo: { ...runtime.sessions.linuxdo, identityTrust: 'confirmed' },
            yaohuo: { ...runtime.sessions.yaohuo, identityTrust: 'confirmed' }
          }
        })
      );
      await act(async () => {
        release.resolve();
        await refresh;
      });
      expect(await view.findByText('linuxdo 新消息')).toBeTruthy();
      expect(await view.findByText('yaohuo 新消息')).toBeTruthy();
      expect(listPage).toHaveBeenCalledTimes(2);
      expect(listAllPage).toHaveBeenCalledTimes(refetching ? 2 : 1);
      expect(view.getByText(notification.title)).toBeTruthy();
    }
  );

  it.each([
    'first-commits-first',
    'second-commits-during-check',
    'all-commit-together',
    'all-commit-after-checks'
  ] as const)(
    'loads every newly confirmed source across an all-source unknown retry when commits arrive as %s',
    async (mode) => {
      appQueryClient.clear();
      const identities: Record<NotificationSource, string> = {
        nodeseek: 'nodeseek:1',
        linuxdo: 'linuxdo:2',
        yaohuo: 'yaohuo:3'
      };
      const releaseAggregate = Promise.withResolvers<void>();
      let holdAggregate = true;
      const adapterCalls: NotificationSource[] = [];
      const makeAdapter = (source: NotificationSource): NotificationAdapter =>
        ({
          listPage: jest.fn(async () => {
            adapterCalls.push(source);
            if (holdAggregate) await releaseAggregate.promise;
            return {
              quality: 'complete' as const,
              items: [{ ...notification, source, id: `${source}-1`, title: `${source} 本轮消息` }],
              cursor: `${source}-2`,
              hasMore: true
            };
          })
        }) as unknown as NotificationAdapter;
      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: makeAdapter('nodeseek'),
          linuxdo: makeAdapter('linuxdo'),
          yaohuo: makeAdapter('yaohuo')
        },
        readAccess: (source) => ({
          identityKey: identities[source],
          userId: identities[source].split(':')[1]!
        }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const listAllPageSpy = jest.spyOn(gateway, 'listAllPage');
      const listPageSpy = jest.spyOn(gateway, 'listPage');

      let currentRuntime = routeRuntime(gateway);
      currentRuntime.activeSources = [];
      currentRuntime.identityKeys = { ...identities };
      currentRuntime.identitySignature = 'nodeseek|linuxdo|yaohuo:nodeseek:1|linuxdo:2|yaohuo:3';
      for (const site of notificationSources) {
        currentRuntime.sessions[site] = { ...currentRuntime.sessions[site], identityTrust: 'unknown' };
      }

      const tree = (value: NotificationRouteRuntimeValue) => (
        <NotificationRouteRuntimeProvider value={value}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );

      let view: Awaited<ReturnType<typeof render>> | undefined;
      const sourcesCommitted = Promise.withResolvers<void>();
      const commitSources = async (sources: NotificationSource[]) => {
        const nextActive = notificationSources.filter(
          (site) => currentRuntime.activeSources.includes(site) || sources.includes(site)
        );
        const nextSessions = { ...currentRuntime.sessions };
        for (const site of sources) {
          nextSessions[site] = { ...nextSessions[site], isLoggedIn: true, identityTrust: 'confirmed' };
        }
        currentRuntime = { ...currentRuntime, activeSources: nextActive, sessions: nextSessions };
        await view!.rerender(tree(currentRuntime));
        if (notificationSources.every((site) => nextActive.includes(site))) sourcesCommitted.resolve();
      };

      const reconcile = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(async (candidate) => {
        if (mode === 'all-commit-together') {
          await commitSources(['nodeseek', 'linuxdo', 'yaohuo']);
        } else if (mode === 'second-commits-during-check' && candidate === 'nodeseek') {
          await commitSources(['nodeseek']);
          await commitSources(['linuxdo']);
        } else if (mode !== 'all-commit-after-checks') {
          await commitSources([candidate]);
        }
        return { status: 'same', session: createSiteSessionStates()[candidate] };
      });
      currentRuntime.reconcileAccountStatus = reconcile;

      view = await render(tree(currentRuntime), { wrapper: QueryTestWrapper });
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
        await act(async () => {
          releaseAggregate.resolve();
        });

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
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );

  it('retains loaded history pages and skips re-reading an empty site already covered by the aggregate retry', async () => {
    appQueryClient.clear();
    const identities: Record<NotificationSource, string> = {
      nodeseek: 'nodeseek:1',
      linuxdo: 'linuxdo:2',
      yaohuo: 'yaohuo:3'
    };
    const identitySignature = 'nodeseek|linuxdo|yaohuo:nodeseek:1|linuxdo:2|yaohuo:3';
    const listQueryKey = forumQueryKeys.notificationList({
      source: 'all',
      categoryId: null,
      identityKey: identitySignature,
      unreadOnly: false
    });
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
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            adapterReads.nodeseek.push(cursor);
            return cursor === 'ns-2'
              ? {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'nodeseek', id: 'ns-p2', title: 'NodeSeek 历史页' }],
                  cursor: 'ns-3',
                  hasMore: true
                }
              : {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'nodeseek', id: 'ns-p1', title: 'NodeSeek 首页' }],
                  cursor: 'ns-2',
                  hasMore: true
                };
          })
        } as unknown as NotificationAdapter,
        linuxdo: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            adapterReads.linuxdo.push(cursor);
            return { quality: 'complete' as const, items: [], cursor: null, hasMore: false };
          })
        } as unknown as NotificationAdapter,
        yaohuo: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            adapterReads.yaohuo.push(cursor);
            return {
              quality: 'complete' as const,
              items: [{ ...notification, source: 'yaohuo', id: 'yh-p1', title: '妖火 补读消息' }],
              cursor: 'yh-2',
              hasMore: true
            };
          })
        } as unknown as NotificationAdapter
      },
      readAccess: (source) => ({
        identityKey: identities[source],
        userId: identities[source].split(':')[1]!
      }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const listAllPageSpy = jest.spyOn(gateway, 'listAllPage');
    const listPageSpy = jest.spyOn(gateway, 'listPage');

    let currentRuntime = routeRuntime(gateway);
    currentRuntime.activeSources = [];
    currentRuntime.identityKeys = { ...identities };
    currentRuntime.identitySignature = identitySignature;
    for (const site of notificationSources) {
      currentRuntime.sessions[site] = { ...currentRuntime.sessions[site], identityTrust: 'unknown' };
    }
    const tree = (value: NotificationRouteRuntimeValue) => (
      <NotificationRouteRuntimeProvider value={value}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );

    let view: Awaited<ReturnType<typeof render>> | undefined;
    const sourcesCommitted = Promise.withResolvers<void>();
    const commitSources = async (sources: NotificationSource[]) => {
      const nextActive = notificationSources.filter(
        (site) => currentRuntime.activeSources.includes(site) || sources.includes(site)
      );
      const nextSessions = { ...currentRuntime.sessions };
      for (const site of sources) {
        nextSessions[site] = { ...nextSessions[site], isLoggedIn: true, identityTrust: 'confirmed' };
      }
      currentRuntime = { ...currentRuntime, activeSources: nextActive, sessions: nextSessions };
      await view!.rerender(tree(currentRuntime));
      if (notificationSources.every((source) => nextActive.includes(source))) sourcesCommitted.resolve();
    };
    currentRuntime.reconcileAccountStatus = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(
      async (candidate) => {
        if (candidate === 'nodeseek') await commitSources(['nodeseek', 'linuxdo']);
        else await commitSources([candidate]);
        return { status: 'same', session: createSiteSessionStates()[candidate] };
      }
    );

    view = await render(tree(currentRuntime), { wrapper: QueryTestWrapper });
    try {
      await fireEvent.press(view.getByText('重试账号核对'));
      await sourcesCommitted.promise;
      expect(await view.findByText('NodeSeek 首页')).toBeTruthy();
      expect(await view.findByText('NodeSeek 历史页')).toBeTruthy();
      expect(await view.findByText('妖火 补读消息')).toBeTruthy();
      expect(view.queryByText('旧缓存 NS-1')).toBeNull();
      expect(view.queryByText('旧缓存 LD-1')).toBeNull();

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
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it.each([
    'blur',
    'account-switch',
    'filter-change',
    'filter-change with queued backfill',
    'filter-change during account check'
  ] as const)('discards stale all-source retry and backfill results after %s', async (change) => {
    appQueryClient.clear();
    let linuxdoIdentity = 'linuxdo:userA';
    let linuxdoEpoch = 0;
    const pendingLinuxdoA = Promise.withResolvers<NotificationPage>();
    const linuxdoCalls: string[] = [];
    const pendingFirstPage = Promise.withResolvers<void>();
    const pendingAccountCheck = Promise.withResolvers<void>();
    const queuedBackfill = change === 'filter-change with queued backfill';
    const holdAccountCheck = change === 'filter-change during account check';
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: {
          listPage: jest.fn(async () => {
            if (queuedBackfill) await pendingFirstPage.promise;
            return {
              quality: 'complete' as const,
              items: [{ ...notification, source: 'nodeseek', id: 'ns-a', title: 'NodeSeek A 消息' }],
              cursor: null,
              hasMore: false
            };
          })
        } as unknown as NotificationAdapter,
        linuxdo: {
          listPage: jest.fn(async ({ identityKey, unreadOnly }: Parameters<NotificationAdapter['listPage']>[0]) => {
            linuxdoCalls.push(identityKey);
            if (identityKey === 'linuxdo:userA') {
              if (!unreadOnly) return pendingLinuxdoA.promise;
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-current', title: '当前未读 linuxdo 消息' }],
                cursor: null,
                hasMore: false
              };
            }
            return {
              quality: 'complete' as const,
              items: [{ ...notification, source: 'linuxdo', id: 'ld-b', title: 'linuxdo B 新账号消息' }],
              cursor: null,
              hasMore: false
            };
          })
        } as unknown as NotificationAdapter,
        yaohuo: {
          listPage: jest.fn(async () => ({
            quality: 'complete' as const,
            items: [{ ...notification, source: 'yaohuo', id: 'yh-a', title: '妖火 A 消息' }],
            cursor: null,
            hasMore: false
          }))
        } as unknown as NotificationAdapter
      },
      readAccess: (source) =>
        source === 'linuxdo'
          ? { identityKey: linuxdoIdentity, userId: linuxdoIdentity.split(':')[1]! }
          : { identityKey: `${source}:userA`, userId: 'userA' },
      requestSessionEpoch: (source) => (source === 'linuxdo' ? linuxdoEpoch : 0),
      privateAccessAllowed: (source, id) => (source === 'linuxdo' ? id === linuxdoIdentity : true),
      sourceAllowed: () => true
    });

    const oldSignature = 'nodeseek|linuxdo|yaohuo:nodeseek:userA|linuxdo:userA|yaohuo:userA';
    const oldQueryKey = forumQueryKeys.notificationList({
      source: 'all',
      categoryId: null,
      identityKey: oldSignature,
      unreadOnly: false
    });
    let currentRuntime = routeRuntime(gateway);
    currentRuntime.activeSources = [];
    currentRuntime.identityKeys = {
      nodeseek: 'nodeseek:userA',
      linuxdo: 'linuxdo:userA',
      yaohuo: 'yaohuo:userA'
    };
    currentRuntime.identitySignature = oldSignature;
    for (const site of notificationSources) {
      currentRuntime.sessions[site] = { ...currentRuntime.sessions[site], identityTrust: 'unknown' };
    }

    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const tree = (value: NotificationRouteRuntimeValue) => (
      <NotificationRouteRuntimeProvider value={value}>
        <NavigationContainer ref={navigation}>
          <FocusTestStack.Navigator initialRouteName="notifications">
            <FocusTestStack.Screen name="notifications">
              {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
            </FocusTestStack.Screen>
            <FocusTestStack.Screen name="Other">{() => <Text>其他页面</Text>}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );

    const publishRuntime = React.createRef<(runtime: NotificationRouteRuntimeValue) => void>();
    const reconcile = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(async (candidate) => {
      if (candidate === 'yaohuo' && queuedBackfill) pendingFirstPage.resolve();
      if (candidate === 'linuxdo' && holdAccountCheck) await pendingAccountCheck.promise;
      const nextActive = notificationSources.filter(
        (site) => currentRuntime.activeSources.includes(site) || site === candidate
      );
      currentRuntime = {
        ...currentRuntime,
        activeSources: nextActive,
        sessions: {
          ...currentRuntime.sessions,
          [candidate]: { ...currentRuntime.sessions[candidate], isLoggedIn: true, identityTrust: 'confirmed' }
        }
      };
      publishRuntime.current?.(currentRuntime);
      return { status: 'same', session: createSiteSessionStates()[candidate] };
    });
    currentRuntime.reconcileAccountStatus = reconcile;

    const view = await render(
      <MutableNotificationRuntime initial={currentRuntime} publish={publishRuntime} tree={tree} />,
      { wrapper: QueryTestWrapper }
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
        pendingLinuxdoA.resolve({
          quality: 'complete',
          items: [{ ...notification, source: 'linuxdo', id: 'ld-stale', title: '过期 linuxdo A 消息' }],
          cursor: 'ld-stale-2',
          hasMore: true
        });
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
      pendingLinuxdoA.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('coordinates pending aggregate source backfill with concurrent pagination without duplicating page zero or losing later pages', async () => {
    appQueryClient.clear();
    const identities: Record<NotificationSource, string> = {
      nodeseek: 'nodeseek:1',
      linuxdo: 'linuxdo:2',
      yaohuo: 'yaohuo:3'
    };
    const pendingLinuxdoPage0 = Promise.withResolvers<NotificationPage>();
    const linuxdoReads: (string | null | undefined)[] = [];
    let heldFirstLinuxdoPage0 = false;
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            if (cursor === 'ns-2') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'nodeseek', id: 'ns-2', title: 'NodeSeek 第 2 页' }],
                cursor: 'ns-3',
                hasMore: true
              };
            }
            if (cursor === 'ns-3') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'nodeseek', id: 'ns-3', title: 'NodeSeek 第 3 页' }],
                cursor: null,
                hasMore: false
              };
            }
            return {
              quality: 'complete' as const,
              items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 第 1 页' }],
              cursor: 'ns-2',
              hasMore: true
            };
          })
        } as unknown as NotificationAdapter,
        linuxdo: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            linuxdoReads.push(cursor);
            if (!cursor) {
              if (!heldFirstLinuxdoPage0) {
                heldFirstLinuxdoPage0 = true;
                return pendingLinuxdoPage0.promise;
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-1', title: 'linuxdo 第 1 页' }],
                cursor: 'ld-2',
                hasMore: true
              };
            }
            if (cursor === 'ld-2') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-2', title: 'linuxdo 第 2 页' }],
                cursor: 'ld-3',
                hasMore: true
              };
            }
            if (cursor === 'ld-3') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-3', title: 'linuxdo 第 3 页' }],
                cursor: null,
                hasMore: false
              };
            }
            return { quality: 'complete' as const, items: [], cursor: null, hasMore: false };
          })
        } as unknown as NotificationAdapter,
        yaohuo: {
          listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
        } as unknown as NotificationAdapter
      },
      readAccess: (source) => ({
        identityKey: identities[source],
        userId: identities[source].split(':')[1]!
      }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });

    const states = createSiteSessionStates();
    for (const site of ['nodeseek', 'linuxdo'] as const) {
      states[site] = {
        ...states[site],
        status: 'logged-in',
        currentUser: { ...testAccountUser(site), id: identities[site].split(':')[1]! }
      };
    }
    let currentRuntime = routeRuntime(gateway);
    currentRuntime.enabledNotificationSources = ['nodeseek', 'linuxdo'];
    currentRuntime.activeSources = ['nodeseek'];
    currentRuntime.identityKeys = { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo };
    currentRuntime.identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
    currentRuntime.sessions = projectTestAccountSessions(states);
    currentRuntime.sessions.linuxdo = { ...currentRuntime.sessions.linuxdo, identityTrust: 'unknown' };

    const tree = (value: NotificationRouteRuntimeValue) => (
      <NotificationRouteRuntimeProvider value={value}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );

    let view: Awaited<ReturnType<typeof render>> | undefined;
    currentRuntime.reconcileAccountStatus = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(
      async (candidate) => {
        if (candidate === 'linuxdo') {
          currentRuntime = {
            ...currentRuntime,
            activeSources: ['nodeseek', 'linuxdo'],
            sessions: {
              ...currentRuntime.sessions,
              linuxdo: { ...currentRuntime.sessions.linuxdo, isLoggedIn: true, identityTrust: 'confirmed' }
            }
          };
          await view!.rerender(tree(currentRuntime));
        }
        return { status: 'same', session: createSiteSessionStates()[candidate] };
      }
    );

    view = await render(tree(currentRuntime), { wrapper: QueryTestWrapper });
    try {
      expect(await view.findByText('NodeSeek 第 1 页')).toBeTruthy();

      await fireEvent.press(view.getByRole('button', { name: '重试账号核对 linux.do' }));
      await waitFor(() => expect(linuxdoReads).toEqual([undefined]));

      // Advance pagination twice while linux.do page-0 backfill is still in-flight.
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('NodeSeek 第 2 页')).toBeTruthy();
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('NodeSeek 第 3 页')).toBeTruthy();

      expect(linuxdoReads.filter((cursor) => cursor === undefined)).toHaveLength(1);

      await act(async () => {
        pendingLinuxdoPage0.resolve({
          quality: 'complete',
          items: [{ ...notification, source: 'linuxdo', id: 'ld-1', title: 'linuxdo 第 1 页' }],
          cursor: 'ld-2',
          hasMore: true
        });
      });

      expect(await view.findByText('linuxdo 第 1 页')).toBeTruthy();
      expect(view.queryByText(/重复的消息分页/)).toBeNull();

      await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('linuxdo 第 2 页')).toBeTruthy();

      await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('linuxdo 第 3 页')).toBeTruthy();

      expect(linuxdoReads).toEqual([undefined, 'ld-2', 'ld-3']);
      expect(view.queryByText(/重复的消息分页/)).toBeNull();
    } finally {
      pendingLinuxdoPage0.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('keeps aggregate backfill items and next cursor when backfill settles while pagination is in flight', async () => {
    appQueryClient.clear();
    const identities: Record<NotificationSource, string> = {
      nodeseek: 'nodeseek:1',
      linuxdo: 'linuxdo:2',
      yaohuo: 'yaohuo:3'
    };
    const pendingLinuxdoPage0 = Promise.withResolvers<NotificationPage>();
    const pendingNodeSeekPage2 = Promise.withResolvers<NotificationPage>();
    const linuxdoReads: (string | null | undefined)[] = [];
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            if (cursor === 'ns-2') return pendingNodeSeekPage2.promise;
            return {
              quality: 'complete' as const,
              items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 首页' }],
              cursor: 'ns-2',
              hasMore: true
            };
          })
        } as unknown as NotificationAdapter,
        linuxdo: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            linuxdoReads.push(cursor);
            if (!cursor) return pendingLinuxdoPage0.promise;
            if (cursor === 'ld-2') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-2', title: 'linuxdo 次页' }],
                cursor: 'ld-3',
                hasMore: true
              };
            }
            if (cursor === 'ld-3') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-3', title: 'linuxdo 末页' }],
                cursor: null,
                hasMore: false
              };
            }
            return { quality: 'complete' as const, items: [], cursor: null, hasMore: false };
          })
        } as unknown as NotificationAdapter,
        yaohuo: {
          listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
        } as unknown as NotificationAdapter
      },
      readAccess: (source) => ({
        identityKey: identities[source],
        userId: identities[source].split(':')[1]!
      }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });

    const states = createSiteSessionStates();
    for (const site of ['nodeseek', 'linuxdo'] as const) {
      states[site] = {
        ...states[site],
        status: 'logged-in',
        currentUser: { ...testAccountUser(site), id: identities[site].split(':')[1]! }
      };
    }
    let currentRuntime = routeRuntime(gateway);
    currentRuntime.enabledNotificationSources = ['nodeseek', 'linuxdo'];
    currentRuntime.activeSources = ['nodeseek'];
    currentRuntime.identityKeys = { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo };
    currentRuntime.identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
    currentRuntime.sessions = projectTestAccountSessions(states);
    currentRuntime.sessions.linuxdo = { ...currentRuntime.sessions.linuxdo, identityTrust: 'unknown' };

    const tree = (value: NotificationRouteRuntimeValue) => (
      <NotificationRouteRuntimeProvider value={value}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );

    let view: Awaited<ReturnType<typeof render>> | undefined;
    currentRuntime.reconcileAccountStatus = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(
      async (candidate) => {
        if (candidate === 'linuxdo') {
          currentRuntime = {
            ...currentRuntime,
            activeSources: ['nodeseek', 'linuxdo'],
            sessions: {
              ...currentRuntime.sessions,
              linuxdo: { ...currentRuntime.sessions.linuxdo, isLoggedIn: true, identityTrust: 'confirmed' }
            }
          };
          await view!.rerender(tree(currentRuntime));
        }
        return { status: 'same', session: createSiteSessionStates()[candidate] };
      }
    );

    view = await render(tree(currentRuntime), { wrapper: QueryTestWrapper });
    try {
      expect(await view.findByText('NodeSeek 首页')).toBeTruthy();

      await fireEvent.press(view.getByRole('button', { name: '重试账号核对 linux.do' }));
      await waitFor(() => expect(linuxdoReads).toEqual([undefined]));

      // Start pagination while backfill is pending, then finish backfill BEFORE pagination finishes.
      await fireEvent.press(view.getByTestId('notification-list-end'));
      await act(async () => {
        pendingLinuxdoPage0.resolve({
          quality: 'complete',
          items: [{ ...notification, source: 'linuxdo', id: 'ld-1', title: 'linuxdo 首页' }],
          cursor: 'ld-2',
          hasMore: true
        });
      });
      await act(async () => {
        pendingNodeSeekPage2.resolve({
          quality: 'complete',
          items: [{ ...notification, source: 'nodeseek', id: 'ns-2', title: 'NodeSeek 末页' }],
          cursor: null,
          hasMore: false
        });
      });

      expect(await view.findByText('NodeSeek 末页')).toBeTruthy();
      expect(await view.findByText('linuxdo 首页')).toBeTruthy();

      await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('linuxdo 次页')).toBeTruthy();

      await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('linuxdo 末页')).toBeTruthy();

      expect(linuxdoReads).toEqual([undefined, 'ld-2', 'ld-3']);
    } finally {
      pendingLinuxdoPage0.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
      pendingNodeSeekPage2.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('never rewinds an already-advanced aggregate tail cursor when a page-zero source retry settles late', async () => {
    appQueryClient.clear();
    const identities: Record<NotificationSource, string> = {
      nodeseek: 'nodeseek:1',
      linuxdo: 'linuxdo:2',
      yaohuo: 'yaohuo:3'
    };
    const identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
    const listQueryKey = forumQueryKeys.notificationList({
      source: 'all',
      categoryId: null,
      identityKey: identitySignature,
      unreadOnly: false
    });
    const linuxdoReads: (string | null | undefined)[] = [];
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: {
          listPage: jest.fn(async () => ({
            quality: 'complete' as const,
            items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 首页' }],
            cursor: 'ns-2',
            hasMore: true
          }))
        } as unknown as NotificationAdapter,
        linuxdo: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            linuxdoReads.push(cursor);
            if (!cursor) {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-1', title: 'linuxdo 第 1 页' }],
                cursor: 'ld-2',
                hasMore: true
              };
            }
            if (cursor === 'ld-3') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-3', title: 'linuxdo 第 3 页' }],
                cursor: null,
                hasMore: false
              };
            }
            return { quality: 'complete' as const, items: [], cursor: null, hasMore: false };
          })
        } as unknown as NotificationAdapter,
        yaohuo: {
          listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
        } as unknown as NotificationAdapter
      },
      readAccess: (source) => ({
        identityKey: identities[source],
        userId: identities[source].split(':')[1]!
      }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });

    const runtime = routeRuntime(gateway);
    runtime.enabledNotificationSources = ['nodeseek', 'linuxdo'];
    runtime.activeSources = ['nodeseek', 'linuxdo'];
    runtime.identityKeys = { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo };
    runtime.identitySignature = identitySignature;

    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    try {
      expect(await view.findByText('NodeSeek 首页')).toBeTruthy();
      linuxdoReads.length = 0;

      // Simulate page 0 needing retry while pages 1-2 already advanced linux.do from page 2 (ld-2) to page 3 (ld-3).
      await act(async () => {
        appQueryClient.setQueryData(listQueryKey, {
          pages: [
            {
              items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 首页' }],
              errors: { linuxdo: { kind: 'ordinary', message: '暂不可用' } },
              hasMore: true,
              nextPage: { allCursors: { nodeseek: 'ns-2', linuxdo: null } }
            },
            {
              items: [{ ...notification, source: 'linuxdo', id: 'ld-1-dup', title: 'linuxdo 已拉取页 1' }],
              errors: {},
              hasMore: true,
              nextPage: { allCursors: { nodeseek: 'ns-3', linuxdo: 'ld-2' } }
            },
            {
              items: [{ ...notification, source: 'linuxdo', id: 'ld-2', title: 'linuxdo 第 2 页' }],
              errors: {},
              hasMore: true,
              nextPage: { allCursors: { nodeseek: null, linuxdo: 'ld-3' } }
            }
          ],
          pageParams: [{}, { allCursors: { nodeseek: 'ns-2' } }, { allCursors: { nodeseek: 'ns-3', linuxdo: 'ld-2' } }]
        });
      });

      await fireEvent.press(await view.findByRole('button', { name: '重试 linux.do' }));
      expect(await view.findByText('linuxdo 第 1 页')).toBeTruthy();
      expect(view.queryByText(/重复的消息分页/)).toBeNull();

      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('linuxdo 第 3 页')).toBeTruthy();
      expect(linuxdoReads).toEqual([undefined, 'ld-3']);
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('binds account status retry callbacks to their originating source filter and ignores stale callbacks after switching', async () => {
    appQueryClient.clear();
    const identities: Record<NotificationSource, string> = {
      nodeseek: 'nodeseek:1',
      linuxdo: 'linuxdo:2',
      yaohuo: 'yaohuo:3'
    };
    const makeAdapter = (source: NotificationSource): NotificationAdapter =>
      ({
        getCategories: jest.fn(async () => [{ id: 'all', label: '全部' }]),
        listPage: jest.fn(async () => ({
          quality: 'complete' as const,
          items: [{ ...notification, source, id: `${source}-1`, title: `${source} 恢复消息` }],
          cursor: null,
          hasMore: false
        }))
      }) as unknown as NotificationAdapter;
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: makeAdapter('nodeseek'),
        linuxdo: makeAdapter('linuxdo'),
        yaohuo: makeAdapter('yaohuo')
      },
      readAccess: (source) => ({
        identityKey: identities[source],
        userId: identities[source].split(':')[1]!
      }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const listAllPageSpy = jest.spyOn(gateway, 'listAllPage');
    const listPageSpy = jest.spyOn(gateway, 'listPage');

    let currentRuntime = routeRuntime(gateway);
    currentRuntime.activeSources = [];
    currentRuntime.identityKeys = { ...identities };
    currentRuntime.identitySignature = 'nodeseek|linuxdo|yaohuo:nodeseek:1|linuxdo:2|yaohuo:3';
    for (const site of notificationSources) {
      currentRuntime.sessions[site] = { ...currentRuntime.sessions[site], identityTrust: 'unknown' };
    }

    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const tree = (value: NotificationRouteRuntimeValue) => (
      <NotificationRouteRuntimeProvider value={value}>
        <NavigationContainer ref={navigation}>
          <FocusTestStack.Navigator initialRouteName="notifications">
            <FocusTestStack.Screen name="notifications" initialParams={{ source: 'nodeseek' }}>
              {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
            </FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );

    let view: Awaited<ReturnType<typeof render>> | undefined;
    const reconcile = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(async (candidate) => {
      const nextActive = notificationSources.filter(
        (site) => currentRuntime.activeSources.includes(site) || site === candidate
      );
      currentRuntime = {
        ...currentRuntime,
        activeSources: nextActive,
        sessions: {
          ...currentRuntime.sessions,
          [candidate]: { ...currentRuntime.sessions[candidate], isLoggedIn: true, identityTrust: 'confirmed' }
        }
      };
      await view!.rerender(tree(currentRuntime));
      return { status: 'same', session: createSiteSessionStates()[candidate] };
    });
    currentRuntime.reconcileAccountStatus = reconcile;

    view = await render(tree(currentRuntime), { wrapper: QueryTestWrapper });
    try {
      expect(view.getByText('账号状态暂不可确认')).toBeTruthy();
      expect(mockListNavigationProps.source).toBe('nodeseek');
      const staleNodeSeekRetry = mockListNavigationProps.onRetryAccountStatus;

      // Switch from NodeSeek single-site view to the aggregate "全部" view, then invoke the stale callback.
      await fireEvent.press(view.getByTestId('notification-source-all'));
      await waitFor(() => expect(mockListNavigationProps.source).toBe('all'));

      await act(async () => {
        await staleNodeSeekRetry();
      });

      expect(reconcile).not.toHaveBeenCalled();
      expect(listAllPageSpy).not.toHaveBeenCalled();
      expect(listPageSpy).not.toHaveBeenCalled();

      // The fresh "全部" retry button still recovers every unknown site one by one.
      await fireEvent.press(view.getByRole('button', { name: '重试账号核对' }));
      expect(await view.findByText('nodeseek 恢复消息')).toBeTruthy();
      expect(await view.findByText('linuxdo 恢复消息')).toBeTruthy();
      expect(await view.findByText('yaohuo 恢复消息')).toBeTruthy();
      expect(reconcile.mock.calls.map(([site]) => site)).toEqual(['nodeseek', 'linuxdo', 'yaohuo']);
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it.each<['retry-first' | 'refresh-first', 'success' | 'failure', 'pull-to-refresh' | 'refetch']>([
    ['retry-first', 'success', 'pull-to-refresh'],
    ['refresh-first', 'success', 'pull-to-refresh'],
    ['retry-first', 'failure', 'pull-to-refresh'],
    ['refresh-first', 'failure', 'pull-to-refresh'],
    ['retry-first', 'success', 'refetch'],
    ['refresh-first', 'failure', 'refetch']
  ])(
    'prevents a stale single-site page-zero retry (%s, %s, via %s) from overwriting a newer refresh or attaching errors',
    async (order, outcome, trigger) => {
      appQueryClient.clear();
      const identityKey = 'linuxdo:7';
      const listQueryKey = forumQueryKeys.notificationList({
        source: 'linuxdo',
        categoryId: 'all',
        identityKey,
        unreadOnly: false
      });
      const pendingOldRetry = Promise.withResolvers<NotificationPage>();
      const pendingRefresh = Promise.withResolvers<NotificationPage>();
      const page0Attempts: number[] = [];
      const nextCursorsRequested: (string | null | undefined)[] = [];
      let page0Calls = 0;

      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          linuxdo: {
            ...notificationAdapters.linuxdo,
            getCategories: jest.fn(async () => [{ id: 'all', label: '所有通知' }]),
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              if (!cursor) {
                page0Calls += 1;
                page0Attempts.push(page0Calls);
                if (page0Calls === 1) throw new Error('首页加载失败');
                if (page0Calls === 2) return pendingOldRetry.promise;
                return pendingRefresh.promise;
              }
              nextCursorsRequested.push(cursor);
              if (cursor === '30') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'linuxdo', id: 'ld-fresh-p2', title: '新刷新下一页消息' }],
                  cursor: null,
                  hasMore: false
                };
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-stale-p2', title: '旧重试下一页消息' }],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter
        },
        privateAccessAllowed: () => true,
        sourceAllowed: () => true,
        readAccess: () => ({ identityKey, userId: '7' })
      });

      const runtime = routeRuntime(gateway);
      runtime.enabledNotificationSources = ['linuxdo'];
      runtime.activeSources = ['linuxdo'];
      runtime.identityKeys = { linuxdo: identityKey };
      runtime.identitySignature = `linuxdo:${identityKey}`;

      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: { source: 'linuxdo' } }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );

      let refetchPromise: Promise<void> | undefined;
      try {
        expect(await view.findByRole('button', { name: '重试 linux.do' })).toBeTruthy();

        await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
        await waitFor(() => expect(page0Attempts).toEqual([1, 2]));

        if (trigger === 'pull-to-refresh') {
          await fireEvent.press(view.getByTestId('notification-list-refresh'));
        } else {
          await act(async () => {
            refetchPromise = appQueryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
          });
        }
        await waitFor(() => expect(page0Attempts).toEqual([1, 2, 3]));

        const settleOldRetry = async () => {
          await act(async () => {
            if (outcome === 'success') {
              pendingOldRetry.resolve({
                quality: 'complete',
                items: [{ ...notification, source: 'linuxdo', id: 'ld-old-retry', title: '旧重试消息' }],
                cursor: '15',
                hasMore: true
              });
            } else {
              pendingOldRetry.reject(new Error('旧重试失败'));
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          });
        };
        const settleRefresh = async () => {
          await act(async () => {
            pendingRefresh.resolve({
              quality: 'complete',
              items: [{ ...notification, source: 'linuxdo', id: 'ld-fresh-refresh', title: '新刷新消息' }],
              cursor: '30',
              hasMore: true
            });
            await refetchPromise;
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          });
        };

        if (order === 'retry-first') {
          await settleOldRetry();
          await settleRefresh();
        } else {
          await settleRefresh();
          expect(await view.findByText('新刷新消息')).toBeTruthy();
          await settleOldRetry();
        }

        expect(await view.findByText('新刷新消息')).toBeTruthy();
        expect(view.queryByText('旧重试消息')).toBeNull();
        expect(view.queryByText(/旧重试失败|首页加载失败/)).toBeNull();
        expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull();

        await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
        await fireEvent.press(view.getByTestId('notification-list-end'));
        expect(await view.findByText('新刷新下一页消息')).toBeTruthy();
        expect(nextCursorsRequested).toEqual(['30']);
      } finally {
        pendingOldRetry.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        pendingRefresh.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        await refetchPromise?.catch(() => undefined);
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );

  it.each<['retry-first' | 'refresh-first', 'success' | 'failure']>([
    ['retry-first', 'success'],
    ['refresh-first', 'success'],
    ['retry-first', 'failure'],
    ['refresh-first', 'failure']
  ])(
    'prevents a stale aggregate page-two retry (%s, %s) from overwriting a newer pull-to-refresh or re-attaching errors',
    async (order, outcome) => {
      appQueryClient.clear();
      const identities: Record<NotificationSource, string> = {
        nodeseek: 'nodeseek:1',
        linuxdo: 'linuxdo:2',
        yaohuo: 'yaohuo:3'
      };
      const identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
      const listQueryKey = forumQueryKeys.notificationList({
        source: 'all',
        categoryId: null,
        identityKey: identitySignature,
        unreadOnly: false
      });
      const pendingOldRetry = Promise.withResolvers<NotificationPage>();
      const pendingRefreshPage2 = Promise.withResolvers<NotificationPage>();
      let refreshStarted = false;
      let ldPage2FailedOnce = false;
      let oldRetryStarted = false;
      let refreshPage2Started = false;
      const linuxdoCursors: (string | null | undefined)[] = [];

      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: {
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              if (!cursor) {
                return refreshStarted
                  ? {
                      quality: 'complete' as const,
                      items: [{ ...notification, source: 'nodeseek', id: 'ns-r1', title: 'NodeSeek 刷新第 1 页' }],
                      cursor: 'ns-r2',
                      hasMore: true
                    }
                  : {
                      quality: 'complete' as const,
                      items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 第 1 页' }],
                      cursor: 'ns-2',
                      hasMore: true
                    };
              }
              if (cursor === 'ns-2') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'nodeseek', id: 'ns-2', title: 'NodeSeek 第 2 页' }],
                  cursor: 'ns-3',
                  hasMore: true
                };
              }
              if (cursor === 'ns-3') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'nodeseek', id: 'ns-3', title: 'NodeSeek 第 3 页' }],
                  cursor: null,
                  hasMore: false
                };
              }
              if (cursor === 'ns-r2') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'nodeseek', id: 'ns-r2', title: 'NodeSeek 刷新第 2 页' }],
                  cursor: 'ns-r3',
                  hasMore: true
                };
              }
              if (cursor === 'ns-r3') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'nodeseek', id: 'ns-r3', title: 'NodeSeek 刷新第 3 页' }],
                  cursor: null,
                  hasMore: false
                };
              }
              return { quality: 'complete' as const, items: [], cursor: null, hasMore: false };
            })
          } as unknown as NotificationAdapter,
          linuxdo: {
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              linuxdoCursors.push(cursor);
              if (!cursor) {
                return refreshStarted
                  ? {
                      quality: 'complete' as const,
                      items: [{ ...notification, source: 'linuxdo', id: 'ld-r1', title: 'linuxdo 刷新第 1 页' }],
                      cursor: 'ld-r2',
                      hasMore: true
                    }
                  : {
                      quality: 'complete' as const,
                      items: [{ ...notification, source: 'linuxdo', id: 'ld-1', title: 'linuxdo 第 1 页' }],
                      cursor: 'ld-2',
                      hasMore: true
                    };
              }
              if (cursor === 'ld-2') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'linuxdo', id: 'ld-2', title: 'linuxdo 第 2 页' }],
                  cursor: 'ld-3',
                  hasMore: true
                };
              }
              if (cursor === 'ld-3') {
                if (!ldPage2FailedOnce) {
                  ldPage2FailedOnce = true;
                  throw new Error('第3页加载失败');
                }
                oldRetryStarted = true;
                return pendingOldRetry.promise;
              }
              if (cursor === 'ld-r2') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'linuxdo', id: 'ld-r2', title: 'linuxdo 刷新第 2 页' }],
                  cursor: 'ld-r3',
                  hasMore: true
                };
              }
              if (cursor === 'ld-r3') {
                refreshPage2Started = true;
                return pendingRefreshPage2.promise;
              }
              if (cursor === 'ld-r4') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'linuxdo', id: 'ld-r4', title: 'linuxdo 刷新第 4 页' }],
                  cursor: null,
                  hasMore: false
                };
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-old-4', title: 'linuxdo 旧第 4 页' }],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter,
          yaohuo: {
            listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
          } as unknown as NotificationAdapter
        },
        readAccess: (source) => ({
          identityKey: identities[source],
          userId: identities[source].split(':')[1]!
        }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });

      const runtime = routeRuntime(gateway);
      runtime.enabledNotificationSources = ['nodeseek', 'linuxdo'];
      runtime.activeSources = ['nodeseek', 'linuxdo'];
      runtime.identityKeys = { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo };
      runtime.identitySignature = identitySignature;

      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );

      try {
        expect(await view.findByText('linuxdo 第 1 页')).toBeTruthy();

        await fireEvent.press(view.getByTestId('notification-list-end'));
        expect(await view.findByText('linuxdo 第 2 页')).toBeTruthy();

        await fireEvent.press(view.getByTestId('notification-list-end'));
        expect(await view.findByText('NodeSeek 第 3 页')).toBeTruthy();
        expect(await view.findByRole('button', { name: '重试 linux.do' })).toBeTruthy();

        await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
        await waitFor(() => expect(oldRetryStarted).toBe(true));

        refreshStarted = true;
        await fireEvent.press(view.getByTestId('notification-list-refresh'));
        await waitFor(() => expect(refreshPage2Started).toBe(true));

        const settleOldRetry = async () => {
          await act(async () => {
            if (outcome === 'success') {
              pendingOldRetry.resolve({
                quality: 'complete',
                items: [{ ...notification, source: 'linuxdo', id: 'ld-old-3', title: 'linuxdo 旧第 3 页重试消息' }],
                cursor: 'ld-old-4',
                hasMore: true
              });
            } else {
              pendingOldRetry.reject(new Error('旧第3页重试失败'));
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          });
        };
        const settleRefresh = async () => {
          await act(async () => {
            pendingRefreshPage2.resolve({
              quality: 'complete',
              items: [{ ...notification, source: 'linuxdo', id: 'ld-r3', title: 'linuxdo 刷新第 3 页' }],
              cursor: 'ld-r4',
              hasMore: true
            });
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          });
        };

        if (order === 'retry-first') {
          await settleOldRetry();
          await settleRefresh();
        } else {
          await settleRefresh();
          expect(await view.findByText('linuxdo 刷新第 3 页')).toBeTruthy();
          await settleOldRetry();
        }

        expect(await view.findByText('linuxdo 刷新第 3 页')).toBeTruthy();
        expect(view.queryByText('linuxdo 旧第 3 页重试消息')).toBeNull();
        expect(view.queryByText(/旧第3页重试失败|第3页加载失败/)).toBeNull();
        expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull();

        const cached = appQueryClient.getQueryData<{
          pages: {
            errors: Partial<Record<NotificationSource, unknown>>;
            nextPage: { allCursors?: Partial<Record<NotificationSource, string | null>> };
          }[];
        }>(listQueryKey);
        expect(cached?.pages[2]?.errors.linuxdo).toBeUndefined();
        expect(cached?.pages[2]?.nextPage.allCursors?.linuxdo).toBe('ld-r4');

        await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
        await fireEvent.press(view.getByTestId('notification-list-end'));
        expect(await view.findByText('linuxdo 刷新第 4 页')).toBeTruthy();
        expect(linuxdoCursors).not.toContain('ld-old-4');
        expect(linuxdoCursors.at(-1)).toBe('ld-r4');
      } finally {
        pendingOldRetry.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        pendingRefreshPage2.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );

  it('keeps the first partial page visible when a source retry is also partial', async () => {
    appQueryClient.clear();
    const identities = { linuxdo: 'linuxdo:42', nodeseek: 'nodeseek:44' };
    const partialPage = (id: string): NotificationPage => ({
      items: [{ ...notification, source: 'linuxdo', id, title: id }],
      cursor: 'ld:2',
      hasMore: true,
      quality: 'partial'
    });
    const linuxdo = jest
      .fn<NotificationAdapter['listPage']>()
      .mockResolvedValueOnce(partialPage('第一次有效消息'))
      .mockResolvedValueOnce(partialPage('重试新消息'));
    const nodeseek = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => ({
      items: [{ ...notification, id: cursor ?? 'ns:1', title: cursor ? 'NodeSeek 续页' : 'NodeSeek 首屏' }],
      cursor: cursor ? null : 'ns:2',
      hasMore: !cursor,
      quality: 'complete'
    }));
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        linuxdo: { ...notificationAdapters.linuxdo, listPage: linuxdo },
        nodeseek: { ...notificationAdapters.nodeseek, listPage: nodeseek }
      },
      readAccess: (source) => {
        const userId = source === 'linuxdo' ? '42' : '44';
        return { identityKey: `${source}:${userId}`, userId };
      },
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const runtime = routeRuntime(gateway);
    runtime.enabledNotificationSources = runtime.activeSources = ['linuxdo', 'nodeseek'];
    runtime.identityKeys = identities;
    runtime.identitySignature = 'linuxdo:42|nodeseek:44';
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    try {
      await view.findByText('第一次有效消息');
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      await view.findByText('重试新消息');
      expect(view.getByText('第一次有效消息')).toBeTruthy();
      expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy();

      await fireEvent.press(view.getByTestId('notification-list-end'));
      await view.findByText('NodeSeek 续页');
      expect(linuxdo.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, undefined]);
      expect(nodeseek.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, 'ns:2']);
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it.each([
    { retryNext: '54', continuedAt: '54', refreshPartial: false },
    { retryNext: '60', continuedAt: '90', refreshPartial: false },
    { retryNext: null, continuedAt: null, refreshPartial: false },
    { retryNext: '60', continuedAt: '90', refreshPartial: true }
  ])(
    'keeps successful refresh pages and repairs a failed source with retry cursor $retryNext (partial refresh: $refreshPartial)',
    async ({ retryNext, continuedAt, refreshPartial }) => {
      appQueryClient.clear();
      const identities = { linuxdo: 'linuxdo:42', yaohuo: 'yaohuo:43', nodeseek: 'nodeseek:44' };
      const page = (
        source: NotificationSource,
        id: string,
        cursor: string | null,
        quality: NotificationPage['quality'] = 'complete'
      ): NotificationPage => ({
        items: [{ ...notification, source, id, title: id }],
        cursor,
        hasMore: cursor !== null,
        quality
      });
      let phase: 'initial' | 'refresh' | 'partial' | 'complete' = 'initial';
      const linuxdo = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
        if (phase === 'initial') {
          if (!cursor) return page('linuxdo', 'linuxdo 旧首页', '30');
          if (cursor === '30') return page('linuxdo', 'linuxdo 旧第 2 页', '60');
          if (cursor === '60') return page('linuxdo', 'linuxdo 旧第 3 页', '90');
        }
        if (phase === 'refresh' && !cursor) return page('linuxdo', 'linuxdo 新首页', '24');
        if (phase === 'refresh' && cursor === '24' && refreshPartial)
          return page('linuxdo', 'linuxdo 刷新部分有效消息', '54', 'partial');
        if (phase === 'partial' && cursor === '24') return page('linuxdo', 'linuxdo 部分有效消息', '54', 'partial');
        if (phase === 'complete' && cursor === '24') return page('linuxdo', 'linuxdo 恢复第 2 页', retryNext);
        if (phase === 'complete' && cursor === continuedAt) return page('linuxdo', 'linuxdo 恢复续页', null);
        throw new Error('linuxdo 消息读取失败');
      });
      const yaohuo = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => {
        const index = Number(cursor || '1');
        const cycle = phase === 'initial' ? '初始' : '刷新';
        return page('yaohuo', `妖火 ${cycle}第 ${index} 页`, index < 5 ? String(index + 1) : null);
      });
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          linuxdo: { ...notificationAdapters.linuxdo, listPage: linuxdo },
          yaohuo: { ...notificationAdapters.yaohuo, listPage: yaohuo }
        },
        readAccess: (source) => ({ identityKey: identities[source], userId: identities[source].split(':')[1]! }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const runtime = routeRuntime(gateway);
      runtime.enabledNotificationSources = runtime.activeSources = ['linuxdo', 'yaohuo'];
      runtime.identityKeys = identities;
      runtime.identitySignature = 'linuxdo:42|yaohuo:43';
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        await view.findByText('linuxdo 旧首页');
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await view.findByText('linuxdo 旧第 2 页');
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await view.findByText('linuxdo 旧第 3 页');
        phase = 'refresh';
        await fireEvent.press(view.getByTestId('notification-list-refresh'));
        await view.findByText('妖火 刷新第 3 页');
        if (refreshPartial) {
          expect(view.getByText('linuxdo 刷新部分有效消息')).toBeTruthy();
          expect(view.getByText('linuxdo 旧第 2 页')).toBeTruthy();
          expect(view.getByText('linuxdo 旧第 3 页')).toBeTruthy();
        }
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await view.findByText('妖火 刷新第 4 页');
        expect(linuxdo.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, '30', '60', undefined, '24']);

        phase = 'partial';
        await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
        await view.findByText('linuxdo 部分有效消息');
        expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy();
        expect(view.getByText('linuxdo 旧第 2 页')).toBeTruthy();
        expect(view.getByText('linuxdo 旧第 3 页')).toBeTruthy();
        expect(linuxdo.mock.calls.at(-1)?.[0].cursor).toBe('24');

        phase = 'complete';
        await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
        await view.findByText('linuxdo 恢复第 2 页');
        expect(view.getByText('linuxdo 新首页')).toBeTruthy();
        expect(view.queryByText('linuxdo 旧首页')).toBeNull();
        expect(view.queryByText('linuxdo 部分有效消息')).toBeNull();
        expect(view.queryByText('linuxdo 刷新部分有效消息')).toBeNull();
        expect(Boolean(view.queryByText('linuxdo 旧第 3 页'))).toBe(retryNext === '60');
        expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull();
        await fireEvent.press(view.getByTestId('notification-list-end'));
        await view.findByText('妖火 刷新第 5 页');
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
      } finally {
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );

  it.each(['failed head', 'retry settles first', 'refresh settles first', 'incompatible cursor'] as const)(
    'retains loaded history or a newer page retry when %s',
    async (scenario) => {
      appQueryClient.clear();
      const identities = { nodeseek: 'nodeseek:1', linuxdo: 'linuxdo:2', yaohuo: 'yaohuo:3' };
      const firstRefresh = Promise.withResolvers<NotificationPage>();
      const sourceRetry = Promise.withResolvers<NotificationPage>();
      let refreshing = false;
      let failedRefreshHead = false;
      let initialLinuxDoSecondPage = true;
      let retrySignal: AbortSignal | undefined;
      const page = (source: NotificationSource, id: string, cursor: string | null = null): NotificationPage => ({
        quality: 'complete',
        items: [{ ...notification, source, id, title: id }],
        cursor,
        hasMore: cursor !== null
      });
      const nodeSeek = jest.fn(async ({ cursor }: { cursor?: string | null }) =>
        cursor
          ? page('nodeseek', refreshing ? 'NodeSeek 新历史' : 'NodeSeek 旧历史')
          : page('nodeseek', refreshing ? 'NodeSeek 新首页' : 'NodeSeek 旧首页', refreshing ? null : 'ns:2')
      );
      const linuxDo = jest.fn(async ({ cursor, signal }: { cursor?: string | null; signal?: AbortSignal }) => {
        if (!cursor) {
          if (refreshing && scenario === 'failed head') {
            if (failedRefreshHead) return page('linuxdo', 'linux.do 新重试首页', 'ld:2');
            failedRefreshHead = true;
            throw new Error('linux.do 首页连接失败');
          }
          if (refreshing) return firstRefresh.promise;
          return page('linuxdo', 'linux.do 旧首页', 'ld:2');
        }
        if (cursor === 'ld:3') return page('linuxdo', 'linux.do 第三页');
        if (scenario === 'failed head') return page('linuxdo', 'linux.do 旧历史', 'ld:3');
        if (initialLinuxDoSecondPage) {
          initialLinuxDoSecondPage = false;
          throw new Error('linux.do 历史暂时不可用');
        }
        if (!retrySignal) {
          retrySignal = signal;
          return sourceRetry.promise;
        }
        return page('linuxdo', 'linux.do 旧刷新回执');
      });
      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: { listPage: nodeSeek } as unknown as NotificationAdapter,
          linuxdo: { listPage: linuxDo } as unknown as NotificationAdapter,
          yaohuo: { listPage: jest.fn(async () => page('yaohuo', '妖火')) } as unknown as NotificationAdapter
        },
        readAccess: (source) => ({ identityKey: identities[source], userId: identities[source].split(':')[1]! }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const runtime = routeRuntime(gateway);
      runtime.enabledNotificationSources = runtime.activeSources = ['nodeseek', 'linuxdo'];
      runtime.identityKeys = { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo };
      runtime.identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        expect(await view.findByText('linux.do 旧首页')).toBeTruthy();
        await fireEvent.press(view.getByTestId('notification-list-end'));
        expect(await view.findByText('NodeSeek 旧历史')).toBeTruthy();
        if (scenario === 'failed head') expect(await view.findByText('linux.do 旧历史')).toBeTruthy();
        else expect(await view.findByRole('button', { name: '重试 linux.do' })).toBeTruthy();
        refreshing = true;
        await fireEvent.press(view.getByTestId('notification-list-refresh'));
        if (scenario !== 'failed head') {
          await waitFor(() => expect(linuxDo).toHaveBeenCalledTimes(3));
          await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
          await waitFor(() => expect(retrySignal).toBeDefined());
          if (scenario === 'retry settles first') {
            await act(async () => sourceRetry.resolve(page('linuxdo', 'linux.do 新重试成功', 'ld:3')));
          }
        }
        await act(async () =>
          firstRefresh.resolve(
            page('linuxdo', 'linux.do 刷新首页', scenario === 'incompatible cursor' ? 'ld:other' : 'ld:2')
          )
        );
        expect(await view.findByText('NodeSeek 新首页')).toBeTruthy();
        expect(view.queryByText('NodeSeek 旧历史')).toBeNull();
        if (scenario !== 'failed head') {
          expect(retrySignal?.aborted).toBe(false);
          await act(async () => sourceRetry.resolve(page('linuxdo', 'linux.do 新重试成功', 'ld:3')));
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
          await fireEvent.press(view.getByTestId('notification-list-end'));
          expect(await view.findByText('linux.do 第三页')).toBeTruthy();
          expect(linuxDo.mock.calls.map(([request]) => request.cursor)).toEqual([
            undefined,
            'ld:2',
            undefined,
            undefined,
            'ld:3'
          ]);
        }
      } finally {
        firstRefresh.resolve(page('linuxdo', 'linux.do 清理首页'));
        sourceRetry.resolve(page('linuxdo', 'linux.do 清理重试'));
        await view.unmount();
      }
    }
  );

  it('still applies normal non-raced retries on single-site page zero and aggregate page two', async () => {
    appQueryClient.clear();
    const identities: Record<NotificationSource, string> = {
      nodeseek: 'nodeseek:1',
      linuxdo: 'linuxdo:2',
      yaohuo: 'yaohuo:3'
    };
    const identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
    let singlePage0Failed = false;
    let aggPage2Failed = false;
    const singleCursors: (string | null | undefined)[] = [];
    const aggCursors: (string | null | undefined)[] = [];

    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: {
          listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
            if (!cursor) {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 第 1 页' }],
                cursor: 'ns-2',
                hasMore: true
              };
            }
            if (cursor === 'ns-2') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'nodeseek', id: 'ns-2', title: 'NodeSeek 第 2 页' }],
                cursor: 'ns-3',
                hasMore: true
              };
            }
            return {
              quality: 'complete' as const,
              items: [{ ...notification, source: 'nodeseek', id: 'ns-3', title: 'NodeSeek 第 3 页' }],
              cursor: null,
              hasMore: false
            };
          })
        } as unknown as NotificationAdapter,
        linuxdo: {
          getCategories: jest.fn(async () => [{ id: 'all', label: '所有通知' }]),
          listPage: jest.fn(async ({ categoryId, cursor }: { categoryId?: string; cursor?: string | null }) => {
            if (categoryId) {
              singleCursors.push(cursor);
              if (!cursor) {
                if (!singlePage0Failed) {
                  singlePage0Failed = true;
                  throw new Error('单站首页失败');
                }
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'linuxdo', id: 'ld-s1', title: '单站重试恢复首页' }],
                  cursor: '15',
                  hasMore: true
                };
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-s2', title: '单站重试下一页' }],
                cursor: null,
                hasMore: false
              };
            }
            aggCursors.push(cursor);
            if (!cursor) {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-a1', title: '聚合第 1 页' }],
                cursor: 'ld-2',
                hasMore: true
              };
            }
            if (cursor === 'ld-2') {
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-a2', title: '聚合第 2 页' }],
                cursor: 'ld-3',
                hasMore: true
              };
            }
            if (cursor === 'ld-3') {
              if (!aggPage2Failed) {
                aggPage2Failed = true;
                throw new Error('聚合第 3 页失败');
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-a3', title: '聚合第 3 页恢复' }],
                cursor: 'ld-4',
                hasMore: true
              };
            }
            return {
              quality: 'complete' as const,
              items: [{ ...notification, source: 'linuxdo', id: 'ld-a4', title: '聚合第 4 页' }],
              cursor: null,
              hasMore: false
            };
          })
        } as unknown as NotificationAdapter,
        yaohuo: {
          listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
        } as unknown as NotificationAdapter
      },
      readAccess: (source) => ({
        identityKey: identities[source],
        userId: identities[source].split(':')[1]!
      }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });

    const runtime = routeRuntime(gateway);
    runtime.enabledNotificationSources = ['nodeseek', 'linuxdo'];
    runtime.activeSources = ['nodeseek', 'linuxdo'];
    runtime.identityKeys = { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo };
    runtime.identitySignature = identitySignature;

    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    try {
      expect(await view.findByText('聚合第 1 页')).toBeTruthy();
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('聚合第 2 页')).toBeTruthy();
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByRole('button', { name: '重试 linux.do' })).toBeTruthy();

      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      expect(await view.findByText('聚合第 3 页恢复')).toBeTruthy();
      expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull();
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('聚合第 4 页')).toBeTruthy();
      expect(aggCursors).toEqual([undefined, 'ld-2', 'ld-3', 'ld-3', 'ld-4']);

      await fireEvent.press(view.getByTestId('notification-source-linuxdo'));
      expect(await view.findByRole('button', { name: '重试 linux.do' })).toBeTruthy();
      await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
      expect(await view.findByText('单站重试恢复首页')).toBeTruthy();
      expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull();
      await fireEvent.press(view.getByTestId('notification-list-end'));
      expect(await view.findByText('单站重试下一页')).toBeTruthy();
      expect(singleCursors).toEqual([undefined, undefined, '15']);
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it.each(['switched-to-confirmed', 'switched-to-anonymous', 'switched-while-still-unknown'] as const)(
    'ignores a stale unified account-status retry callback after an account switch while staying on all sources: %s',
    async (mode) => {
      appQueryClient.clear();
      const identities: Record<NotificationSource, string> = {
        nodeseek: 'nodeseek:userA',
        linuxdo: 'linuxdo:userA',
        yaohuo: 'yaohuo:userA'
      };
      const makeAdapter = (source: NotificationSource): NotificationAdapter =>
        ({
          listPage: jest.fn(async () => ({
            quality: 'complete' as const,
            items: [{ ...notification, source, id: `${source}-1`, title: `${source} 新账号消息` }],
            cursor: null,
            hasMore: false
          }))
        }) as unknown as NotificationAdapter;
      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: makeAdapter('nodeseek'),
          linuxdo: makeAdapter('linuxdo'),
          yaohuo: makeAdapter('yaohuo')
        },
        readAccess: (source) => ({
          identityKey: identities[source],
          userId: identities[source].split(':')[1]!
        }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const listAllPageSpy = jest.spyOn(gateway, 'listAllPage');
      const listPageSpy = jest.spyOn(gateway, 'listPage');

      let currentRuntime = routeRuntime(gateway);
      currentRuntime.activeSources = [];
      currentRuntime.identityKeys = { ...identities };
      currentRuntime.identitySignature = 'nodeseek|linuxdo|yaohuo:nodeseek:userA|linuxdo:userA|yaohuo:userA';
      for (const site of notificationSources) {
        currentRuntime.sessions[site] = { ...currentRuntime.sessions[site], identityTrust: 'unknown' };
      }

      const tree = (value: NotificationRouteRuntimeValue) => (
        <NotificationRouteRuntimeProvider value={value}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );

      let view: Awaited<ReturnType<typeof render>> | undefined;
      const reconcile = jest.fn<NotificationRouteRuntimeValue['reconcileAccountStatus']>(async (candidate) => {
        const nextActive = notificationSources.filter(
          (site) => currentRuntime.activeSources.includes(site) || site === candidate
        );
        currentRuntime = {
          ...currentRuntime,
          activeSources: nextActive,
          sessions: {
            ...currentRuntime.sessions,
            [candidate]: { ...currentRuntime.sessions[candidate], isLoggedIn: true, identityTrust: 'confirmed' }
          }
        };
        await view!.rerender(tree(currentRuntime));
        return { status: 'same', session: createSiteSessionStates()[candidate] };
      });
      currentRuntime.reconcileAccountStatus = reconcile;

      view = await render(tree(currentRuntime), { wrapper: QueryTestWrapper });
      try {
        expect(view.getByText('账号状态暂不可确认')).toBeTruthy();
        expect(mockListNavigationProps.source).toBe('all');
        expect(mockListNavigationProps.categoryId).toBe('');
        expect(mockListNavigationProps.unreadOnly).toBe(false);
        expect(view.getByRole('button', { name: '重试账号核对' })).toBeTruthy();
        const staleUnifiedRetry = mockListNavigationProps.onRetryAccountStatus;

        // Switch NodeSeek account while remaining on "全部" with identical source/categoryId/unreadOnly.
        if (mode === 'switched-to-confirmed') {
          identities.nodeseek = 'nodeseek:userB';
          currentRuntime = {
            ...currentRuntime,
            activeSources: ['nodeseek'],
            identityKeys: { ...currentRuntime.identityKeys, nodeseek: 'nodeseek:userB' },
            identitySignature: 'nodeseek|linuxdo|yaohuo:nodeseek:userB|linuxdo:userA|yaohuo:userA',
            sessionEpochs: { ...currentRuntime.sessionEpochs, nodeseek: 1 },
            sessions: {
              ...currentRuntime.sessions,
              nodeseek: {
                ...currentRuntime.sessions.nodeseek,
                isLoggedIn: true,
                identityTrust: 'confirmed',
                currentUser: { ...testAccountUser('nodeseek'), id: 'userB' }
              }
            }
          };
        } else if (mode === 'switched-to-anonymous') {
          currentRuntime = {
            ...currentRuntime,
            activeSources: [],
            identityKeys: { ...currentRuntime.identityKeys, nodeseek: undefined },
            identitySignature: 'nodeseek|linuxdo|yaohuo:nodeseek:none|linuxdo:userA|yaohuo:userA',
            sessionEpochs: { ...currentRuntime.sessionEpochs, nodeseek: 1 },
            sessions: {
              ...currentRuntime.sessions,
              nodeseek: {
                ...currentRuntime.sessions.nodeseek,
                isLoggedIn: false,
                identityTrust: 'none',
                currentUser: undefined
              }
            }
          };
        } else {
          identities.nodeseek = 'nodeseek:userB';
          currentRuntime = {
            ...currentRuntime,
            activeSources: [],
            identityKeys: { ...currentRuntime.identityKeys, nodeseek: 'nodeseek:userB' },
            identitySignature: 'nodeseek|linuxdo|yaohuo:nodeseek:userB|linuxdo:userA|yaohuo:userA',
            sessionEpochs: { ...currentRuntime.sessionEpochs, nodeseek: 1 }
          };
        }
        await view.rerender(tree(currentRuntime));

        expect(mockListNavigationProps.source).toBe('all');
        expect(mockListNavigationProps.categoryId).toBe('');
        expect(mockListNavigationProps.unreadOnly).toBe(false);
        if (mode === 'switched-to-confirmed') {
          expect(await view.findByText('nodeseek 新账号消息')).toBeTruthy();
          expect(view.queryByRole('button', { name: '重试账号核对' })).toBeNull();
        } else if (mode === 'switched-to-anonymous') {
          expect(view.queryByRole('button', { name: '重试账号核对' })).toBeNull();
        }

        const listAllCallsBeforeStale = listAllPageSpy.mock.calls.length;
        const listPageCallsBeforeStale = listPageSpy.mock.calls.length;

        await act(async () => {
          await staleUnifiedRetry();
        });

        expect(reconcile).not.toHaveBeenCalled();
        expect(listAllPageSpy).toHaveBeenCalledTimes(listAllCallsBeforeStale);
        expect(listPageSpy).toHaveBeenCalledTimes(listPageCallsBeforeStale);

        if (mode === 'switched-while-still-unknown') {
          await fireEvent.press(view.getByRole('button', { name: '重试账号核对' }));
          expect(await view.findByText('nodeseek 新账号消息')).toBeTruthy();
          expect(await view.findByText('linuxdo 新账号消息')).toBeTruthy();
          expect(await view.findByText('yaohuo 新账号消息')).toBeTruthy();
          expect(reconcile.mock.calls.map(([site]) => site)).toEqual(['nodeseek', 'linuxdo', 'yaohuo']);
        }
      } finally {
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );

  it.each(['poll-first', 'backfill-first'] as const)(
    'keeps pending linuxdo verification backfill eligible and clears its block when 60s poll only reads NodeSeek (%s)',
    async (order) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      focusManager.setFocused(true);
      appQueryClient.clear();
      const identities: Record<NotificationSource, string> = {
        nodeseek: 'nodeseek:1',
        linuxdo: 'linuxdo:2',
        yaohuo: 'yaohuo:3'
      };
      const identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
      const pendingBackfill = Promise.withResolvers<NotificationPage>();
      const pendingPollNodeSeek = Promise.withResolvers<NotificationPage>();
      let nodeSeekInitialCalls = 0;
      let linuxdoCalls = 0;
      const requestedAllSources: NotificationSource[][] = [];
      const requestedLinuxdoCursors: (string | null | undefined)[] = [];
      const requestedNodeSeekCursors: (string | null | undefined)[] = [];

      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: {
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              requestedNodeSeekCursors.push(cursor);
              if (!cursor) {
                nodeSeekInitialCalls += 1;
                if (nodeSeekInitialCalls === 1) {
                  return {
                    quality: 'complete' as const,
                    items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 首轮消息' }],
                    cursor: 'ns-2',
                    hasMore: true
                  };
                }
                return pendingPollNodeSeek.promise;
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'nodeseek', id: 'ns-p2', title: 'NodeSeek 轮询次页' }],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter,
          linuxdo: {
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              requestedLinuxdoCursors.push(cursor);
              if (!cursor) {
                linuxdoCalls += 1;
                if (linuxdoCalls === 1) {
                  throw Object.assign(new Error('请先完成 Cloudflare 验证'), { verificationRequired: true });
                }
                return pendingBackfill.promise;
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-p2', title: 'linuxdo 补读次页' }],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter,
          yaohuo: {
            listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
          } as unknown as NotificationAdapter
        },
        readAccess: (source) => ({
          identityKey: identities[source],
          userId: identities[source].split(':')[1]!
        }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const listAllPageOriginal = gateway.listAllPage;
      const listAllPageSpy = jest.spyOn(gateway, 'listAllPage').mockImplementation((options) => {
        requestedAllSources.push([...options.sources]);
        return listAllPageOriginal(options);
      });
      const listPageSpy = jest.spyOn(gateway, 'listPage');

      const readBlocks = new Map<NotificationSource, { epoch: number; error: SourceErrorInfo }>();
      let capturedRecovery: ReadRecovery | undefined;
      let view: Awaited<ReturnType<typeof render>> | undefined;
      const publishRuntime = React.createRef<(runtime: NotificationRouteRuntimeValue) => void>();
      let currentRuntime!: NotificationRouteRuntimeValue;
      const rerenderRuntime = () => {
        currentRuntime = { ...currentRuntime };
        publishRuntime.current?.(currentRuntime);
      };
      const clearReadBlock = jest.fn((source: NotificationSource, epoch: number) => {
        if (readBlocks.get(source)?.epoch === epoch) {
          readBlocks.delete(source);
          rerenderRuntime();
        }
      });
      const reportReadError = jest.fn((source: NotificationSource, error: SourceErrorInfo, epoch: number) => {
        if (
          error.kind === 'verification-required' ||
          error.kind === 'login-required' ||
          error.kind === 'login-expired'
        ) {
          readBlocks.set(source, { epoch, error });
          rerenderRuntime();
        }
      });
      const getReadBlock = jest.fn((source: NotificationSource) => {
        const block = readBlocks.get(source);
        return block && block.epoch === currentRuntime.sessionEpochs[source] ? block.error : undefined;
      });

      currentRuntime = {
        ...routeRuntime(gateway),
        enabledNotificationSources: ['nodeseek', 'linuxdo'],
        activeSources: ['nodeseek', 'linuxdo'],
        identityKeys: { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo },
        identitySignature,
        clearReadBlock,
        getReadBlock,
        reportReadError,
        openAccountSurface: jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(
          async (_source, _message, request) => {
            capturedRecovery = request && 'queryKey' in request ? request : undefined;
          }
        )
      };

      const tree = (value: NotificationRouteRuntimeValue) => (
        <NotificationRouteRuntimeProvider value={value}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );

      let resumePromise: Promise<string> | undefined;
      view = await render(
        <MutableNotificationRuntime initial={currentRuntime} publish={publishRuntime} tree={tree} />,
        { wrapper: QueryTestWrapper }
      );
      try {
        expect(await view.findByText('NodeSeek 首轮消息')).toBeTruthy();
        expect(await view.findByRole('button', { name: '去验证 linux.do' })).toBeTruthy();
        expect(readBlocks.get('linuxdo')?.error.kind).toBe('verification-required');

        await fireEvent.press(view.getByRole('button', { name: '去验证 linux.do' }));
        expect(capturedRecovery).toBeDefined();

        // Start linux.do verification backfill; linux.do read block is still active until backfill completes.
        await act(async () => {
          resumePromise = capturedRecovery!.resume();
        });
        await waitFor(() => expect(linuxdoCalls).toBe(2));

        // Trigger the 60s aggregate poll while linux.do backfill is still pending.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(60_000);
        });
        await waitFor(() => expect(nodeSeekInitialCalls).toBe(2));
        expect(requestedAllSources).toEqual([['nodeseek', 'linuxdo'], ['nodeseek']]);

        const settlePoll = async () => {
          await act(async () => {
            pendingPollNodeSeek.resolve({
              quality: 'complete',
              items: [{ ...notification, source: 'nodeseek', id: 'ns-poll-1', title: 'NodeSeek 轮询新消息' }],
              cursor: 'ns-poll-2',
              hasMore: true
            });
            await Promise.resolve();
          });
        };
        const settleBackfill = async () => {
          await act(async () => {
            pendingBackfill.resolve({
              quality: 'complete',
              items: [{ ...notification, source: 'linuxdo', id: 'ld-bf-1', title: 'linuxdo 验证补读消息' }],
              cursor: 'ld-2',
              hasMore: true
            });
            await Promise.resolve();
          });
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
        expect(readBlocks.get('linuxdo')).toBeUndefined();
        expect(clearReadBlock).toHaveBeenCalledWith('linuxdo', 0);
        expect(view.queryByRole('button', { name: '去验证 linux.do' })).toBeNull();

        // Next pagination continues with BOTH NodeSeek's new poll cursor and linux.do's backfill cursor.
        await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
        await fireEvent.press(view.getByTestId('notification-list-end'));
        expect(await view.findByText('NodeSeek 轮询次页')).toBeTruthy();
        expect(await view.findByText('linuxdo 补读次页')).toBeTruthy();
        expect(requestedAllSources).toEqual([['nodeseek', 'linuxdo'], ['nodeseek'], ['nodeseek', 'linuxdo']]);
        expect(requestedNodeSeekCursors).toEqual([undefined, undefined, 'ns-poll-2']);
        expect(requestedLinuxdoCursors).toEqual([undefined, undefined, 'ld-2']);
        expect(listAllPageSpy).toHaveBeenCalledTimes(3);
        expect(listPageSpy.mock.calls.filter(([site]) => site === 'linuxdo')).toHaveLength(1);
      } finally {
        pendingBackfill.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        pendingPollNodeSeek.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        await resumePromise?.catch(() => undefined);
        await view.unmount();
        appQueryClient.clear();
        focusManager.setFocused(true);
        jest.useRealTimers();
      }
    }
  );

  it.each<['older-first' | 'newer-first', 'success' | 'failure', 'success' | 'failure']>([
    ['older-first', 'success', 'success'],
    ['newer-first', 'success', 'success'],
    ['older-first', 'success', 'failure'],
    ['newer-first', 'success', 'failure'],
    ['older-first', 'failure', 'success'],
    ['newer-first', 'failure', 'success'],
    ['older-first', 'failure', 'failure'],
    ['newer-first', 'failure', 'failure']
  ])(
    'always keeps the newer valid read when older aggregate and newer source retry callbacks swap completion order (%s, older=%s, newer=%s)',
    async (order, olderOutcome, newerOutcome) => {
      appQueryClient.clear();
      focusManager.setFocused(true);
      const identities: Record<NotificationSource, string> = {
        nodeseek: 'nodeseek:1',
        linuxdo: 'linuxdo:2',
        yaohuo: 'yaohuo:3'
      };
      const identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
      const listQueryKey = forumQueryKeys.notificationList({
        source: 'all',
        categoryId: null,
        identityKey: identitySignature,
        unreadOnly: false
      });
      const pendingOlderNodeSeek = Promise.withResolvers<NotificationPage>();
      const pendingOlderLinuxdo = Promise.withResolvers<NotificationPage>();
      const pendingNewerLinuxdo = Promise.withResolvers<NotificationPage>();
      let nodeSeekInitialCalls = 0;
      let linuxdoInitialCalls = 0;
      const nextLinuxdoCursors: (string | null | undefined)[] = [];

      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: {
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              if (!cursor) {
                nodeSeekInitialCalls += 1;
                if (nodeSeekInitialCalls === 1) {
                  return {
                    quality: 'complete' as const,
                    items: [{ ...notification, source: 'nodeseek', id: 'ns-init', title: 'NodeSeek 初始消息' }],
                    cursor: null,
                    hasMore: false
                  };
                }
                return pendingOlderNodeSeek.promise;
              }
              return { quality: 'complete' as const, items: [], cursor: null, hasMore: false };
            })
          } as unknown as NotificationAdapter,
          linuxdo: {
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              if (!cursor) {
                linuxdoInitialCalls += 1;
                if (linuxdoInitialCalls === 1) throw new Error('初始加载失败');
                if (linuxdoInitialCalls === 2) return pendingOlderLinuxdo.promise;
                return pendingNewerLinuxdo.promise;
              }
              nextLinuxdoCursors.push(cursor);
              return {
                quality: 'complete' as const,
                items: [
                  { ...notification, source: 'linuxdo', id: `ld-next-${cursor}`, title: `linuxdo 续页 ${cursor}` }
                ],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter,
          yaohuo: {
            listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
          } as unknown as NotificationAdapter
        },
        readAccess: (source) => ({
          identityKey: identities[source],
          userId: identities[source].split(':')[1]!
        }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });

      const readBlocks = new Map<NotificationSource, { epoch: number; error: SourceErrorInfo }>();
      let view: Awaited<ReturnType<typeof render>> | undefined;
      const publishRuntime = React.createRef<(runtime: NotificationRouteRuntimeValue) => void>();
      let currentRuntime!: NotificationRouteRuntimeValue;
      const rerenderRuntime = () => {
        currentRuntime = { ...currentRuntime };
        publishRuntime.current?.(currentRuntime);
      };
      currentRuntime = {
        ...routeRuntime(gateway),
        enabledNotificationSources: ['nodeseek', 'linuxdo'],
        activeSources: ['nodeseek', 'linuxdo'],
        identityKeys: { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo },
        identitySignature,
        clearReadBlock: jest.fn((source: NotificationSource, epoch: number) => {
          if (readBlocks.get(source)?.epoch === epoch) {
            readBlocks.delete(source);
            rerenderRuntime();
          }
        }),
        getReadBlock: jest.fn((source: NotificationSource) => {
          const block = readBlocks.get(source);
          return block && block.epoch === currentRuntime.sessionEpochs[source] ? block.error : undefined;
        }),
        reportReadError: jest.fn((source: NotificationSource, error: SourceErrorInfo, epoch: number) => {
          if (
            error.kind === 'verification-required' ||
            error.kind === 'login-required' ||
            error.kind === 'login-expired'
          ) {
            readBlocks.set(source, { epoch, error });
            rerenderRuntime();
          }
        })
      };

      const tree = (value: NotificationRouteRuntimeValue) => (
        <NotificationRouteRuntimeProvider value={value}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );

      let refetchPromise: Promise<void> | undefined;
      view = await render(
        <MutableNotificationRuntime initial={currentRuntime} publish={publishRuntime} tree={tree} />,
        { wrapper: QueryTestWrapper }
      );
      try {
        expect(await view.findByText('NodeSeek 初始消息')).toBeTruthy();
        expect(await view.findByRole('button', { name: '重试 linux.do' })).toBeTruthy();

        // Launch older aggregate refetch reading BOTH NodeSeek and linux.do.
        await act(async () => {
          refetchPromise = appQueryClient.refetchQueries({ queryKey: listQueryKey, exact: true });
        });
        await waitFor(() => expect(linuxdoInitialCalls).toBe(2));

        // While older aggregate refetch is still in flight, user triggers newer retry for linux.do.
        await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
        await waitFor(() => expect(linuxdoInitialCalls).toBe(3));

        const settleOlder = async () => {
          await act(async () => {
            pendingOlderNodeSeek.resolve({
              quality: 'complete',
              items: [{ ...notification, source: 'nodeseek', id: 'ns-poll', title: 'NodeSeek 轮询更新消息' }],
              cursor: null,
              hasMore: false
            });
            if (olderOutcome === 'success') {
              pendingOlderLinuxdo.resolve({
                quality: 'complete',
                items: [{ ...notification, source: 'linuxdo', id: 'ld-older', title: '旧聚合成功消息' }],
                cursor: 'ld-old-2',
                hasMore: true
              });
            } else {
              pendingOlderLinuxdo.reject(Object.assign(new Error('旧聚合验证失败'), { verificationRequired: true }));
            }
            await refetchPromise;
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          });
        };
        const settleNewer = async () => {
          await act(async () => {
            if (newerOutcome === 'success') {
              pendingNewerLinuxdo.resolve({
                quality: 'complete',
                items: [{ ...notification, source: 'linuxdo', id: 'ld-newer', title: '新重试成功消息' }],
                cursor: 'ld-new-2',
                hasMore: true
              });
            } else {
              pendingNewerLinuxdo.reject(new Error('新重试失败'));
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          });
        };

        if (order === 'older-first') {
          await settleOlder();
          await settleNewer();
        } else {
          await settleNewer();
          await settleOlder();
        }

        expect(await view.findByText('NodeSeek 轮询更新消息')).toBeTruthy();
        if (newerOutcome === 'success') {
          expect(await view.findByText('新重试成功消息')).toBeTruthy();
          expect(view.queryByText('旧聚合成功消息')).toBeNull();
          expect(view.queryByText(/旧聚合验证失败|新重试失败|初始加载失败/)).toBeNull();
          expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull();
          expect(view.queryByRole('button', { name: '去验证 linux.do' })).toBeNull();
          expect(readBlocks.get('linuxdo')).toBeUndefined();

          await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
          await fireEvent.press(view.getByTestId('notification-list-end'));
          expect(await view.findByText('linuxdo 续页 ld-new-2')).toBeTruthy();
          expect(nextLinuxdoCursors).toEqual(['ld-new-2']);
        } else {
          expect(await view.findByText('新重试失败')).toBeTruthy();
          expect(view.queryByText('旧聚合成功消息')).toBeNull();
          expect(view.queryByText('旧聚合验证失败')).toBeNull();
          expect(view.queryByRole('button', { name: '去验证 linux.do' })).toBeNull();
          expect(readBlocks.get('linuxdo')).toBeUndefined();
        }
      } finally {
        pendingOlderNodeSeek.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        pendingOlderLinuxdo.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        pendingNewerLinuxdo.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        await refetchPromise?.catch(() => undefined);
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );

  it.each(['success', 'failure'] as const)(
    'prevents a stale offset pagination callback from reattaching after a full-chain refresh and continues from the new cursor (%s)',
    async (outcome) => {
      appQueryClient.clear();
      focusManager.setFocused(true);
      const identities: Record<NotificationSource, string> = {
        nodeseek: 'nodeseek:1',
        linuxdo: 'linuxdo:2',
        yaohuo: 'yaohuo:3'
      };
      const identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
      const pendingOldOffset = Promise.withResolvers<NotificationPage>();
      let refreshStarted = false;
      let oldOffsetStarted = false;
      const linuxdoCursors: (string | null | undefined)[] = [];
      const nodeSeekCursors: (string | null | undefined)[] = [];

      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: {
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              nodeSeekCursors.push(cursor);
              if (!cursor) {
                return refreshStarted
                  ? {
                      quality: 'complete' as const,
                      items: [{ ...notification, source: 'nodeseek', id: 'ns-r1', title: 'NodeSeek 刷新首页' }],
                      cursor: 'ns-r2',
                      hasMore: true
                    }
                  : {
                      quality: 'complete' as const,
                      items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 初始首页' }],
                      cursor: 'ns-2',
                      hasMore: true
                    };
              }
              if (cursor === 'ns-2') {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'nodeseek', id: 'ns-2', title: 'NodeSeek 旧第2页' }],
                  cursor: null,
                  hasMore: false
                };
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'nodeseek', id: 'ns-r2', title: 'NodeSeek 新链第2页' }],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter,
          linuxdo: {
            listPage: jest.fn(async ({ cursor }: { cursor?: string | null }) => {
              linuxdoCursors.push(cursor);
              if (!cursor) {
                return refreshStarted
                  ? {
                      quality: 'complete' as const,
                      items: [{ ...notification, source: 'linuxdo', id: 'ld-r1', title: 'linuxdo 刷新首页' }],
                      cursor: 'ld-r2',
                      hasMore: true
                    }
                  : {
                      quality: 'complete' as const,
                      items: [{ ...notification, source: 'linuxdo', id: 'ld-1', title: 'linuxdo 初始首页' }],
                      cursor: 'ld-2',
                      hasMore: true
                    };
              }
              if (cursor === 'ld-2') {
                oldOffsetStarted = true;
                return pendingOldOffset.promise;
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-r2', title: 'linuxdo 新链第2页' }],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter,
          yaohuo: {
            listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
          } as unknown as NotificationAdapter
        },
        readAccess: (source) => ({
          identityKey: identities[source],
          userId: identities[source].split(':')[1]!
        }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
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
        ...routeRuntime(gateway),
        enabledNotificationSources: ['nodeseek', 'linuxdo'],
        activeSources: ['nodeseek', 'linuxdo'],
        identityKeys: { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo },
        identitySignature,
        reportReadError
      };

      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: undefined }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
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
            pendingOldOffset.resolve({
              quality: 'complete',
              items: [{ ...notification, source: 'linuxdo', id: 'ld-old-2', title: '旧分页回调消息' }],
              cursor: 'ld-old-3',
              hasMore: true
            });
          } else {
            pendingOldOffset.reject(Object.assign(new Error('旧分页验证失败'), { verificationRequired: true }));
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });

        expect(view.queryByText('旧分页回调消息')).toBeNull();
        expect(view.queryByText('旧分页验证失败')).toBeNull();
        expect(reportReadError).not.toHaveBeenCalled();

        await waitFor(() => expect(view.getByTestId('notification-list-end').props.onPress).toBeDefined());
        await fireEvent.press(view.getByTestId('notification-list-end'));
        expect(await view.findByText('linuxdo 新链第2页')).toBeTruthy();
        expect(await view.findByText('NodeSeek 新链第2页')).toBeTruthy();
        expect(linuxdoCursors).not.toContain('ld-old-3');
        expect(linuxdoCursors.at(-1)).toBe('ld-r2');
        expect(nodeSeekCursors.at(-1)).toBe('ns-r2');
      } finally {
        pendingOldOffset.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );

  it.each(['blur', 'account-switch', 'verification-cancel'] as const)(
    'stops stale verification backfill after waiting for an aggregate poll when %s happens mid-wait',
    async (change) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      focusManager.setFocused(true);
      appQueryClient.clear();
      let linuxdoIdentity = 'linuxdo:userA';
      let linuxdoEpoch = 0;
      const pendingBackfill = Promise.withResolvers<NotificationPage>();
      const pendingPollNodeSeek = Promise.withResolvers<NotificationPage>();
      const verification = new AbortController();
      let backfillSignal: AbortSignal | undefined;
      let nodeSeekInitialCalls = 0;
      let linuxdoUserACalls = 0;
      const requestedAllSources: NotificationSource[][] = [];
      const requestedListPageSources: NotificationSource[] = [];

      const gateway = createNotificationGateway({
        adapters: {
          nodeseek: {
            listPage: jest.fn(async () => {
              nodeSeekInitialCalls += 1;
              if (nodeSeekInitialCalls === 1) {
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'nodeseek', id: 'ns-a1', title: 'NodeSeek 首轮消息' }],
                  cursor: null,
                  hasMore: false
                };
              }
              if (nodeSeekInitialCalls === 2) return pendingPollNodeSeek.promise;
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'nodeseek', id: 'ns-b1', title: 'NodeSeek 切换后消息' }],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter,
          linuxdo: {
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
                return {
                  quality: 'complete' as const,
                  items: [{ ...notification, source: 'linuxdo', id: 'ld-fresh-bf', title: 'linuxdo 新验证补读消息' }],
                  cursor: null,
                  hasMore: false
                };
              }
              return {
                quality: 'complete' as const,
                items: [{ ...notification, source: 'linuxdo', id: 'ld-b1', title: 'linuxdo userB 新账号消息' }],
                cursor: null,
                hasMore: false
              };
            })
          } as unknown as NotificationAdapter,
          yaohuo: {
            listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
          } as unknown as NotificationAdapter
        },
        readAccess: (source) =>
          source === 'linuxdo'
            ? { identityKey: linuxdoIdentity, userId: linuxdoIdentity.split(':')[1]! }
            : { identityKey: 'nodeseek:1', userId: '1' },
        requestSessionEpoch: (source) => (source === 'linuxdo' ? linuxdoEpoch : 0),
        privateAccessAllowed: (source, id) => (source === 'linuxdo' ? id === linuxdoIdentity : true),
        sourceAllowed: () => true
      });
      const originalListAll = gateway.listAllPage;
      jest.spyOn(gateway, 'listAllPage').mockImplementation((options) => {
        requestedAllSources.push([...options.sources]);
        return originalListAll(options);
      });
      const originalListPage = gateway.listPage;
      jest.spyOn(gateway, 'listPage').mockImplementation((source, options) => {
        requestedListPageSources.push(source);
        return originalListPage(source, options);
      });

      const oldSignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:userA';
      const oldQueryKey = forumQueryKeys.notificationList({
        source: 'all',
        categoryId: null,
        identityKey: oldSignature,
        unreadOnly: false
      });
      const readBlocks = new Map<NotificationSource, { epoch: number; error: SourceErrorInfo }>();
      let capturedRecovery: ReadRecovery | undefined;
      let view: Awaited<ReturnType<typeof render>> | undefined;
      const publishRuntime = React.createRef<(runtime: NotificationRouteRuntimeValue) => void>();
      let currentRuntime!: NotificationRouteRuntimeValue;
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const tree = (value: NotificationRouteRuntimeValue) => (
        <NotificationRouteRuntimeProvider value={value}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator initialRouteName="notifications">
              <FocusTestStack.Screen name="notifications">
                {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Other">{() => <Text>其他页面</Text>}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
      const clearReadBlock = jest.fn((source: NotificationSource, epoch: number) => {
        if (readBlocks.get(source)?.epoch === epoch) {
          readBlocks.delete(source);
          currentRuntime = { ...currentRuntime };
          publishRuntime.current?.(currentRuntime);
        }
      });
      const reportReadError = jest.fn((source: NotificationSource, error: SourceErrorInfo, epoch: number) => {
        if (
          error.kind === 'verification-required' ||
          error.kind === 'login-required' ||
          error.kind === 'login-expired'
        ) {
          readBlocks.set(source, { epoch, error });
          currentRuntime = { ...currentRuntime };
          publishRuntime.current?.(currentRuntime);
        }
      });
      currentRuntime = {
        ...routeRuntime(gateway),
        enabledNotificationSources: ['nodeseek', 'linuxdo'],
        activeSources: ['nodeseek', 'linuxdo'],
        identityKeys: { nodeseek: 'nodeseek:1', linuxdo: 'linuxdo:userA' },
        identitySignature: oldSignature,
        clearReadBlock,
        getReadBlock: jest.fn((source: NotificationSource) => {
          const block = readBlocks.get(source);
          return block && block.epoch === currentRuntime.sessionEpochs[source] ? block.error : undefined;
        }),
        reportReadError,
        openAccountSurface: jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(
          async (_source, _message, request) => {
            capturedRecovery = request && 'queryKey' in request ? request : undefined;
          }
        )
      };

      let resumePromise: Promise<string> | undefined;
      view = await render(
        <MutableNotificationRuntime initial={currentRuntime} publish={publishRuntime} tree={tree} />,
        { wrapper: QueryTestWrapper }
      );
      try {
        expect(await view.findByText('NodeSeek 首轮消息')).toBeTruthy();
        await fireEvent.press(await view.findByRole('button', { name: '去验证 linux.do' }));

        await act(async () => {
          resumePromise = capturedRecovery!.resume(verification.signal);
        });
        await waitFor(() => expect(linuxdoUserACalls).toBe(2));

        // 60s aggregate poll launches reading ONLY NodeSeek while linux.do backfill is in flight.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(60_000);
        });
        await waitFor(() => expect(nodeSeekInitialCalls).toBe(2));

        // linux.do backfill resolves its transport first and now waits for the in-flight aggregate poll to settle.
        await act(async () => {
          pendingBackfill.resolve({
            quality: 'complete',
            items: [{ ...notification, source: 'linuxdo', id: 'ld-stale-bf', title: 'linuxdo 旧验证补读消息' }],
            cursor: 'ld-stale-2',
            hasMore: true
          });
          await Promise.resolve();
        });

        if (change === 'blur') {
          await act(async () => navigation.navigate('Other'));
          expect(await view.findByText('其他页面')).toBeTruthy();
        } else if (change === 'account-switch') {
          linuxdoIdentity = 'linuxdo:userB';
          linuxdoEpoch = 1;
          readBlocks.delete('linuxdo');
          currentRuntime = {
            ...currentRuntime,
            identityKeys: { nodeseek: 'nodeseek:1', linuxdo: 'linuxdo:userB' },
            identitySignature: 'nodeseek|linuxdo:nodeseek:1|linuxdo:userB',
            sessionEpochs: { ...currentRuntime.sessionEpochs, linuxdo: 1 }
          };
          await act(async () => publishRuntime.current?.(currentRuntime));
        } else {
          verification.abort();
          capturedRecovery!.cancel?.();
          expect(backfillSignal?.aborted).toBe(true);
        }

        // Now settle the old aggregate poll and flush all microtasks.
        await act(async () => {
          pendingPollNodeSeek.resolve({
            quality: 'complete',
            items: [{ ...notification, source: 'nodeseek', id: 'ns-old-poll', title: 'NodeSeek 过期轮询消息' }],
            cursor: null,
            hasMore: false
          });
          for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
        });

        const outcome = await act(async () => resumePromise);
        expect(outcome).toBe('stale');
        expect(clearReadBlock).not.toHaveBeenCalledWith('linuxdo', 0);
        const oldCached = appQueryClient.getQueryData<{ pages: { items: ForumNotification[] }[] }>(oldQueryKey);
        expect(oldCached?.pages.flatMap((page) => page.items).map((item) => item.id)).not.toContain('ld-stale-bf');
        expect(view.queryByText('linuxdo 旧验证补读消息')).toBeNull();
        expect(requestedListPageSources).toEqual(['linuxdo']);
        if (change === 'verification-cancel') {
          expect(oldCached?.pages.flatMap((page) => page.items).map((item) => item.id)).toContain('ns-old-poll');
          const canceled = capturedRecovery;
          await fireEvent.press(await view.findByRole('button', { name: '去验证 linux.do' }));
          expect(capturedRecovery).not.toBe(canceled);
          const nextVerification = new AbortController();
          expect(await act(() => capturedRecovery!.resume(nextVerification.signal))).toBe('completed');
          expect(await view.findByText('linuxdo 新验证补读消息')).toBeTruthy();
          expect(requestedListPageSources).toEqual(['linuxdo', 'linuxdo']);
        } else if (change === 'account-switch') {
          expect(oldCached?.pages.flatMap((page) => page.items).map((item) => item.id)).not.toContain('ns-old-poll');
          expect(await view.findByText('linuxdo userB 新账号消息')).toBeTruthy();
          expect(requestedAllSources).toEqual([['nodeseek', 'linuxdo'], ['nodeseek'], ['nodeseek', 'linuxdo']]);
        } else {
          expect(oldCached?.pages.flatMap((page) => page.items).map((item) => item.id)).not.toContain('ns-old-poll');
          expect(requestedAllSources).toEqual([['nodeseek', 'linuxdo'], ['nodeseek']]);
        }
      } finally {
        pendingBackfill.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        pendingPollNodeSeek.resolve({ quality: 'complete', items: [], cursor: null, hasMore: false });
        await resumePromise?.catch(() => undefined);
        await view.unmount();
        appQueryClient.clear();
        focusManager.setFocused(true);
        jest.useRealTimers();
      }
    }
  );

  it('backfills a newly confirmed source once in aggregate view when activeSources updates after initial load', async () => {
    appQueryClient.clear();
    focusManager.setFocused(true);
    const identities: Record<NotificationSource, string> = {
      nodeseek: 'nodeseek:1',
      linuxdo: 'linuxdo:2',
      yaohuo: 'yaohuo:3'
    };
    const identitySignature = 'nodeseek|linuxdo:nodeseek:1|linuxdo:2';
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: {
          listPage: jest.fn(async () => ({
            quality: 'complete' as const,
            items: [{ ...notification, source: 'nodeseek', id: 'ns-1', title: 'NodeSeek 首轮消息' }],
            cursor: null,
            hasMore: false
          }))
        } as unknown as NotificationAdapter,
        linuxdo: {
          listPage: jest.fn(async () => ({
            quality: 'complete' as const,
            items: [{ ...notification, source: 'linuxdo', id: 'ld-1', title: 'linuxdo 新确认消息' }],
            cursor: null,
            hasMore: false
          }))
        } as unknown as NotificationAdapter,
        yaohuo: {
          listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false }))
        } as unknown as NotificationAdapter
      },
      readAccess: (source) => ({
        identityKey: identities[source],
        userId: identities[source].split(':')[1]!
      }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const listAllPageSpy = jest.spyOn(gateway, 'listAllPage');
    const listPageSpy = jest.spyOn(gateway, 'listPage');

    const states = createSiteSessionStates();
    for (const site of ['nodeseek', 'linuxdo'] as const) {
      states[site] = {
        ...states[site],
        status: 'logged-in',
        currentUser: { ...testAccountUser(site), id: identities[site].split(':')[1]! }
      };
    }
    let currentRuntime: NotificationRouteRuntimeValue = {
      ...routeRuntime(gateway),
      enabledNotificationSources: ['nodeseek', 'linuxdo'],
      activeSources: ['nodeseek'],
      identityKeys: { nodeseek: identities.nodeseek, linuxdo: identities.linuxdo },
      identitySignature,
      sessions: projectTestAccountSessions(states)
    };
    currentRuntime.sessions.linuxdo = {
      ...currentRuntime.sessions.linuxdo,
      identityTrust: 'unknown',
      isVerifying: true
    };

    const tree = (value: NotificationRouteRuntimeValue) => (
      <NotificationRouteRuntimeProvider value={value}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );

    const view = await render(tree(currentRuntime), { wrapper: QueryTestWrapper });
    try {
      expect(await view.findByText('NodeSeek 首轮消息')).toBeTruthy();
      expect(listAllPageSpy).toHaveBeenCalledTimes(1);
      expect(listAllPageSpy).toHaveBeenCalledWith(expect.objectContaining({ sources: ['nodeseek'] }));
      expect(listPageSpy).not.toHaveBeenCalled();

      // linux.do finishes account confirmation while user stays on "全部".
      currentRuntime = {
        ...currentRuntime,
        activeSources: ['nodeseek', 'linuxdo'],
        sessions: {
          ...currentRuntime.sessions,
          linuxdo: { ...currentRuntime.sessions.linuxdo, identityTrust: 'confirmed', isVerifying: false }
        }
      };
      await view.rerender(tree(currentRuntime));

      expect(await view.findByText('linuxdo 新确认消息')).toBeTruthy();
      expect(listPageSpy).toHaveBeenCalledTimes(1);
      expect(listPageSpy).toHaveBeenCalledWith('linuxdo', expect.objectContaining({ cursor: undefined }));
      expect(listAllPageSpy).toHaveBeenCalledTimes(1);

      // Subsequent benign re-render must not duplicate the backfill.
      await view.rerender(tree({ ...currentRuntime }));
      expect(listPageSpy).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('retries only the selected failed source in the aggregate list', async () => {
    appQueryClient.clear();
    const linuxdoNotification = { ...notification, source: 'linuxdo', id: 'reply:linuxdo' } as ForumNotification;
    const listAllPage = jest.fn(async () => ({
      qualities: {},
      items: [notification],
      pages: { nodeseek: { quality: 'complete' as const, items: [notification], cursor: null, hasMore: false } },
      errors: { linuxdo: { message: '暂不可用' } },
      nextCursors: { nodeseek: null, linuxdo: null },
      hasMore: false
    }));
    const listPage = jest.fn<NotificationRouteRuntimeValue['gateway']['listPage']>(async () => ({
      quality: 'complete' as const,
      items: [linuxdoNotification],
      cursor: null,
      hasMore: false
    }));
    const gateway = {
      listAllPage,
      listPage,
      loadDetail: jest.fn(),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['nodeseek', 'linuxdo'] as const,
      identityKeys: { nodeseek: 'nodeseek:new-account', linuxdo: 'linuxdo:user' },
      identitySignature: 'linuxdo:user|nodeseek:new-account'
    } as NotificationRouteRuntimeValue;

    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
    await waitFor(() => expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull());
    expect(view.getByText('linux.do · 时间未知')).toBeTruthy();
    expect(listPage).toHaveBeenCalledWith(
      'linuxdo',
      expect.objectContaining({
        cursor: undefined,
        expectedIdentityKey: 'linuxdo:user',
        limit: 30,
        signal: expect.any(AbortSignal),
        unreadOnly: false
      })
    );
    expect(listAllPage).toHaveBeenCalledTimes(1);
  });

  it('keeps recovered source pagination reachable after other sources already paged', async () => {
    appQueryClient.clear();
    const nodeSeekPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => ({
      quality: 'complete',
      items: [cursor ? { ...notification, id: 'ns-page-2', title: 'NodeSeek 第二页' } : notification],
      cursor: cursor ? null : 'ns-next',
      hasMore: !cursor
    }));
    const linuxDoPage = jest.fn<NotificationAdapter['listPage']>(async ({ cursor }) => ({
      quality: 'complete',
      items: [
        {
          ...notification,
          source: 'linuxdo',
          id: cursor ? 'ld-page-2' : 'ld-page-1',
          title: cursor ? 'linux.do 第二页' : 'linux.do 恢复首页'
        }
      ],
      cursor: cursor ? null : 'linux-next',
      hasMore: !cursor
    }));
    linuxDoPage.mockRejectedValueOnce(new Error('暂不可用'));
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        nodeseek: { ...notificationAdapters.nodeseek, listPage: nodeSeekPage },
        linuxdo: { ...notificationAdapters.linuxdo, listPage: linuxDoPage }
      },
      readAccess: (source) => ({ identityKey: `${source}:user`, userId: 'user' }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['nodeseek', 'linuxdo'],
      identityKeys: { nodeseek: 'nodeseek:user', linuxdo: 'linuxdo:user' },
      identitySignature: 'linuxdo:user|nodeseek:user'
    } satisfies NotificationRouteRuntimeValue;
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationsRoute
            navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
            route={{ key: 'notifications', name: 'notifications', params: undefined }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByRole('button', { name: '重试 linux.do' })).toBeTruthy());
    await fireEvent.press(view.getByTestId('notification-list-end'));
    expect(await view.findByText('NodeSeek 第二页')).toBeTruthy();
    await fireEvent.press(view.getByTestId('notification-list-end'));
    expect(linuxDoPage).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
    expect(await view.findByText('linux.do 恢复首页')).toBeTruthy();
    await fireEvent.press(view.getByTestId('notification-list-end'));
    expect(await view.findByText('linux.do 第二页')).toBeTruthy();
    expect(view.getByText('NodeSeek 第二页')).toBeTruthy();
    expect(nodeSeekPage.mock.calls.map(([options]) => options.cursor)).toEqual([undefined, 'ns-next']);
    expect(linuxDoPage.mock.calls.map(([options]) => options.cursor)).toEqual([undefined, undefined, 'linux-next']);
  });

  it('cancels an in-flight mark-all when the selected account changes', async () => {
    appQueryClient.clear();
    let resolveWriteAccess!: (access: NotificationAdapterAccess) => void;
    let accessCalls = 0;
    const sourceAdapter: NotificationAdapter = {
      getCategories: jest.fn(async () => [{ id: 'all', label: '全部' }]),
      listPage: jest.fn(async () => ({ quality: 'complete' as const, items: [], cursor: null, hasMore: false })),
      readUnreadSnapshot: jest.fn(async () => ({
        total: 0,
        checkedAt: '2026-08-03T00:00:00Z'
      })),
      loadDetail: jest.fn(async (item: ForumNotification) => ({ notification: item, title: item.title })),
      replyToConversation: jest.fn(async () => ({ confirmed: true })),
      markRead: jest.fn(async () => ({ confirmed: true })),
      markAllRead: jest.fn(async () => ({ confirmed: true }))
    };
    const gateway = createNotificationGateway({
      adapters: {
        nodeseek: sourceAdapter,
        linuxdo: sourceAdapter,
        yaohuo: sourceAdapter
      },
      privateAccessAllowed: () => true,
      readAccess: async () => {
        accessCalls += 1;
        if (accessCalls <= 2) return { identityKey: 'nodeseek:new-account', userId: 'new-account' };
        if (accessCalls === 3) {
          return new Promise<NotificationAdapterAccess>((resolve) => {
            resolveWriteAccess = resolve;
          });
        }
        return { identityKey: 'nodeseek:next-account', userId: 'next-account' };
      },
      sourceAllowed: () => true
    });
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
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '确认')?.onPress?.();
    });

    try {
      const view = await render(screen(), { wrapper: QueryTestWrapper });
      await waitFor(() => expect(view.getByLabelText('将 NodeSeek 全部标记为已读')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('将 NodeSeek 全部标记为已读'));
      await waitFor(() => expect(accessCalls).toBe(3));

      runtime = {
        ...runtime,
        identityKeys: { nodeseek: 'nodeseek:next-account' },
        identitySignature: 'nodeseek:next-account'
      };
      await view.rerender(screen());
      resolveWriteAccess({ identityKey: 'nodeseek:next-account', userId: 'next-account' });

      await waitFor(() => expect(view.getByLabelText('将 NodeSeek 全部标记为已读')).toBeTruthy());
      await waitFor(() =>
        expect(jest.mocked(runtime.refreshSnapshots).mock.calls.flatMap(([target]) => target ?? [])).toEqual([
          { source: 'nodeseek', identityKey: 'nodeseek:new-account', sessionEpoch: 0 }
        ])
      );
      expect(sourceAdapter.markAllRead).not.toHaveBeenCalled();
      expect(runtime.notify).not.toHaveBeenCalled();
    } finally {
      alert.mockRestore();
    }
  });
});
