import { jsonTextResponse } from '../../helpers/jsonResponse';
import './mockMessageReplySheet';
import {
  notificationGateway,
  mockDetailNavigationProps,
  notification,
  notificationDetailTree,
  type FocusTestStackParamList,
  FocusTestStack,
  routeRuntime
} from './notificationRouteFixture';
import {
  createLoggedInSession,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { focusManager } from '@tanstack/react-query';
import { Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ForumNotification, NotificationDetail, NotificationMarkResult } from '@/domain/notifications/models';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { createNotificationGateway } from '@/sources/notificationGateway';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { pressLabels, act, fireEvent, render, waitFor } from '../render';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { testForumUser } from '../../helpers/topicFixtures';

type NotificationGateway = NotificationRouteRuntimeValue['gateway'];

describe('notification read lifecycle', () => {
  async function renderReadLifecycle(markRead: NotificationGateway['markRead']) {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    appQueryClient.clear();
    const detail = { notification, title: 'Read lifecycle', contentText: 'detail' };
    const loadDetail = jest.fn(async () => ({ ...detail }));
    const gateway = notificationGateway({ loadDetail, markRead });
    const runtime = routeRuntime(gateway);
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const tree = (value: NotificationRouteRuntimeValue) => (
      <NotificationRouteRuntimeProvider value={value}>
        <NavigationContainer ref={navigation}>
          <FocusTestStack.Navigator initialRouteName="NotificationDetail">
            <FocusTestStack.Screen
              name="NotificationDetail"
              initialParams={{ notification, identityKey: 'nodeseek:new-account' }}
            >
              {(props) => (
                <NotificationDetailRoute navigation={props.navigation as never} route={props.route as never} />
              )}
            </FocusTestStack.Screen>
            <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );
    const view = await render(tree(runtime), { wrapper: QueryTestWrapper });
    return {
      view,
      navigation,
      loadDetail,
      runtime,
      updateRuntime: (value: NotificationRouteRuntimeValue) => view.rerender(tree(value))
    };
  }

  it.each(['identity-pending', 'source-disabled'] as const)(
    'cancels read access during %s and permits a fresh attempt after restoration',
    async (change) => {
      const markRead = jest
        .fn<NotificationGateway['markRead']>()
        .mockImplementationOnce(
          (_item, _detail, _identity, signal) =>
            new Promise((_resolve, reject) => {
              signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            })
        )
        .mockResolvedValue({ confirmed: true });
      const { runtime, updateRuntime } = await renderReadLifecycle(markRead);
      await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
      await actAndWait(() =>
        updateRuntime(
          change === 'identity-pending'
            ? { ...runtime, identityKeys: {}, activeSources: [] }
            : { ...runtime, enabledNotificationSources: [], activeSources: [] }
        )
      );
      expect(markRead.mock.calls[0][3]!.aborted).toBe(true);
      await waitFor(() => expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(1));
      await actAndWait(() => updateRuntime(runtime));
      await waitFor(() => expect(markRead).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(2));
    }
  );

  it('retries a canceled read on returning to the same detail instance and keeps confirmation', async () => {
    const markRead = jest
      .fn<NotificationGateway['markRead']>()
      .mockImplementationOnce(
        (_item, _detail, _identity, signal) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          })
      )
      .mockResolvedValue({ confirmed: true });
    const { navigation, runtime } = await renderReadLifecycle(markRead);
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
    await act(async () => navigation.navigate('Other'));
    expect(markRead.mock.calls[0][3]!.aborted).toBe(true);
    await waitFor(() => expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(1));
    await act(async () => navigation.goBack());
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(2));
    await act(async () => navigation.navigate('Other'));
    await act(async () => navigation.goBack());
    expect(markRead).toHaveBeenCalledTimes(2);
  });

  it('does not start a queued mark-read retry after the detail has unmounted', async () => {
    const markRead = jest.fn(async () => ({ confirmed: false, message: 'unknown' }));
    const { view, loadDetail } = await renderReadLifecycle(markRead);
    await waitFor(() => expect(view.getByLabelText('重试已读状态')).toBeTruthy());
    const retry = mockDetailNavigationProps.onRetryMark!;
    const reads = loadDetail.mock.calls.length;
    await view.unmount();
    await act(async () => retry());
    expect(loadDetail).toHaveBeenCalledTimes(reads);
    expect(markRead).toHaveBeenCalledTimes(1);
  });

  it.each([12, 13].flatMap((nextRow) => ['comment', 'topic', 'floor'].map((identity) => ({ nextRow, identity }))))(
    'marks each new NodeSeek reply once using $identity when the next delivery uses row $nextRow',
    async ({ nextRow, identity }) => {
      const writes: number[][] = [];
      const identityKey = 'nodeseek:7';
      const fetcher: Fetcher = async (_url, init) => {
        const request = prepareRequestToSend(init);
        if (request?.method !== 'POST') throw new Error('unexpected notification request');
        writes.push(JSON.parse(String(request.body)).replys);
        return jsonTextResponse({ success: true });
      };
      const adapter = notificationAdapters.nodeseek;
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          nodeseek: {
            ...adapter,
            loadDetail: async (item) => ({ notification: item, title: item.id, contentText: 'detail ' + item.id })
          }
        },
        readAccess: () => ({ identityKey, userId: '7', fetcher }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const runtime = {
        ...routeRuntime(gateway),
        identityKeys: { nodeseek: identityKey },
        identitySignature: identityKey
      };
      const open = async (row: number, comment: number) => {
        const target =
          identity === 'comment'
            ? { comment_id: comment, post_id: 102 }
            : identity === 'floor'
              ? { post_id: 102, floor_id: comment }
              : { post_id: comment };
        const page = await adapter.listPage({
          categoryId: 'replies',
          identityKey,
          userId: '7',
          fetcher: async () => jsonTextResponse({ replyList: [{ id: row, ...target, viewed: false }] })
        });
        const view = await render(notificationDetailTree(runtime, { notification: page.items[0]!, identityKey }), {
          wrapper: QueryTestWrapper
        });
        await view.findByText('detail ' + page.items[0]!.id);
        return view;
      };
      const first = await open(12, 98);
      await waitFor(() => expect(writes).toEqual([[12]]));
      await first.unmount();
      const reopened = await open(12, 98);
      expect(writes).toEqual([[12]]);
      await reopened.unmount();
      const next = await open(nextRow, 99);
      await waitFor(() => expect(writes).toEqual([[12], [nextRow]]));
      expect(next.queryByLabelText('重试已读状态')).toBeNull();
    }
  );

  it('shares a pending notification read without letting another detail cancel its owner', async () => {
    appQueryClient.clear();
    const pending = Promise.withResolvers<NotificationMarkResult>();
    const markRead = jest.fn<NotificationGateway['markRead']>(() => pending.promise);
    const detail = { notification, title: notification.title, contentText: 'detail' };
    const reloaded = Promise.withResolvers<NotificationDetail>();
    const loadDetail = jest
      .fn<NotificationGateway['loadDetail']>()
      .mockResolvedValueOnce(detail)
      .mockReturnValueOnce(reloaded.promise);
    const runtime = routeRuntime(notificationGateway({ loadDetail, markRead }));
    const open = () =>
      render(notificationDetailTree(runtime, { notification, identityKey: 'nodeseek:new-account' }), {
        wrapper: QueryTestWrapper
      });
    const first = await open();
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
    const second = await open();
    await waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(2));
    await actResolveAndWait(reloaded, () => reloaded.promise, { ...detail, contentText: 'new detail' });
    expect(await second.findByText('new detail')).toBeTruthy();
    await second.unmount();
    expect(markRead.mock.calls[0][3]?.aborted).toBe(false);
    await actResolveAndWait(pending, () => pending.promise, { confirmed: true });
    expect(markRead).toHaveBeenCalledTimes(1);
    await first.unmount();
  });

  it('keeps a lost mention read receipt across focus changes and a full remount when snapshots are offline', async () => {
    appQueryClient.clear();
    focusManager.setFocused(true);
    const writes: number[][] = [];
    let detailReads = 0;
    const snapshot = jest.fn();
    const fetcher = jest.fn<Fetcher>(async (url, init) => {
      const request = prepareRequestToSend(init);
      if (request?.method === 'POST') {
        writes.push(JSON.parse(String(request.body)).atMe);
        if (writes.length === 1) throw new Error('response lost');
        return jsonTextResponse({ success: true });
      }
      if (new URL(url).pathname === '/api/notification/unread-count') {
        snapshot();
        throw new Error('snapshot offline');
      }
      detailReads++;
      return new Response(
        `<a class="post-title" href="/post-7-1">Topic ${detailReads}</a><div class="op-main"><a href="/space/1">alice</a><article class="post-content">正文</article></div>`
      );
    });
    const open = async (id: number, userId = '7', sessionEpoch = 0, unread = true) => {
      const identityKey = 'nodeseek:' + userId;
      const item: ForumNotification = {
        ...notification,
        id: 'at-me:' + id,
        unread,
        kind: 'mention',
        target: { type: 'topic', topicId: '7', url: 'https://www.nodeseek.com/post-7-1' },
        remoteGroup: 'at-me',
        remoteReadId: String(id)
      };
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey, userId, fetcher }),
        requestSessionEpoch: () => sessionEpoch,
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const runtime = {
        ...routeRuntime(gateway),
        refreshSnapshots: async () => {
          await gateway.readUnreadSnapshot('nodeseek');
          return [];
        },
        sessionEpochs: { ...initialForumSessionEpochs, nodeseek: sessionEpoch },
        identityKeys: { nodeseek: identityKey },
        identitySignature: identityKey
      };
      const nextTitle = 'Topic ' + (detailReads + 1);
      const view = await render(notificationDetailTree(runtime, { notification: item, identityKey }), {
        wrapper: QueryTestWrapper
      });
      expect(await view.findByText(nextTitle)).toBeTruthy();
      return view;
    };
    const first = await open(42);
    await waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1));
    expect(writes).toEqual([[42]]);
    const focusTitle = 'Topic ' + (detailReads + 1);
    await act(async () => focusManager.setFocused(false));
    await act(async () => focusManager.setFocused(true));
    expect(await first.findByText(focusTitle)).toBeTruthy();
    expect(await first.findByLabelText('重试已读状态')).toBeTruthy();
    expect(writes).toEqual([[42]]);
    await first.unmount();
    const alreadyRead = await open(42, '7', 0, false);
    expect(alreadyRead.queryByLabelText('重试已读状态')).toBeNull();
    expect(alreadyRead.queryByText('原站未确认已读状态')).toBeNull();
    expect(mockDetailNavigationProps.onRetryMark).toBeUndefined();
    expect(writes).toEqual([[42]]);
    await alreadyRead.unmount();
    const reopened = await open(42);
    expect(writes).toEqual([[42]]);
    const beforeRetry = detailReads;
    await fireEvent.press(await reopened.findByLabelText('重试已读状态'));
    await waitFor(() => expect(writes).toEqual([[42], [42]]));
    expect(detailReads).toBe(beforeRetry + 1);
    await waitFor(() => expect(reopened.queryByLabelText('重试已读状态')).toBeNull());
    await reopened.unmount();
    const confirmed = await open(42);
    await confirmed.unmount();
    expect(writes).toEqual([[42], [42]]);
    const otherId = await open(43);
    await waitFor(() => expect(writes).toHaveLength(3));
    await otherId.unmount();
    const otherAccount = await open(42, '8');
    await waitFor(() => expect(writes).toHaveLength(4));
    await otherAccount.unmount();
    const newSession = await open(42, '7', 1);
    await waitFor(() => expect(writes).toEqual([[42], [42], [43], [42], [42]]));
    await newSession.unmount();
  });

  it('requires an explicit retry if backgrounding interrupted an already dispatched mark-read', async () => {
    focusManager.setFocused(true);
    const first = Promise.withResolvers<Response>();
    const fetcher = jest.fn<Fetcher>(async (_url, init): Promise<Response> => {
      prepareRequestToSend(init);
      return fetcher.mock.calls.length === 1 ? first.promise : jsonTextResponse({ success: true });
    });
    const item: ForumNotification = {
      ...notification,
      id: 'at-me:42',
      kind: 'mention',
      target: { type: 'topic', topicId: '7', url: 'https://www.nodeseek.com/post-7-1' },
      remoteGroup: 'at-me',
      remoteReadId: '42'
    };
    const loadDetail = jest.fn(async () => ({ notification: item, title: item.title, contentText: 'detail' }));
    const identityKey = 'nodeseek:7';
    const gateway = createNotificationGateway({
      adapters: { ...notificationAdapters, nodeseek: { ...notificationAdapters.nodeseek, loadDetail } },
      readAccess: () => ({ identityKey, userId: '7', fetcher }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const runtime = {
      ...routeRuntime(gateway),
      identityKeys: { nodeseek: identityKey },
      identitySignature: identityKey
    };
    const view = await render(notificationDetailTree(runtime, { notification: item, identityKey }), {
      wrapper: QueryTestWrapper
    });
    try {
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await act(async () => focusManager.setFocused(false));
      await act(async () => first.resolve(jsonTextResponse({ success: true })));
      await act(async () => focusManager.setFocused(true));
      await waitFor(() => expect(loadDetail.mock.calls.length).toBeGreaterThan(1));
      expect(fetcher).toHaveBeenCalledTimes(1);
      await fireEvent.press(await view.findByLabelText('重试已读状态'));
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(view.queryByLabelText('重试已读状态')).toBeNull());
    } finally {
      first.resolve(jsonTextResponse({ success: true }));
      await view.unmount();
      focusManager.setFocused(true);
    }
  });

  it.each(['failure', 'unconfirmed'] as const)(
    'allows explicit retry after %s without retrying on detail refresh or focus changes',
    async (failure) => {
      const markRead = jest.fn<NotificationGateway['markRead']>();
      if (failure === 'failure') markRead.mockRejectedValueOnce(new Error('offline'));
      else markRead.mockResolvedValueOnce({ confirmed: false, message: 'unknown' });
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof markRead>>>();
      markRead.mockReturnValueOnce(pending.promise);
      const { view, loadDetail } = await renderReadLifecycle(markRead);
      await waitFor(() => expect(view.getByLabelText('重试已读状态')).toBeTruthy());
      await act(async () => focusManager.setFocused(false));
      await act(async () => focusManager.setFocused(true));
      await act(async () => jest.advanceTimersByTimeAsync(0));
      expect(markRead).toHaveBeenCalledTimes(1);
      await actAndWait(() =>
        appQueryClient.invalidateQueries({
          queryKey: forumQueryKeys.notificationDetail({
            source: notification.source,
            identityKey: 'nodeseek:new-account',
            notificationId: notification.id,
            sessionEpoch: 0
          })
        })
      );
      expect(markRead).toHaveBeenCalledTimes(1);
      const before = loadDetail.mock.calls.length;
      await pressLabels(view, '重试已读状态', '重试已读状态');
      await waitFor(() => expect(markRead).toHaveBeenCalledTimes(2));
      expect(loadDetail).toHaveBeenCalledTimes(before + 1);
      const signal = markRead.mock.calls[1][3]!;
      await actAndWait(() =>
        appQueryClient.invalidateQueries({
          queryKey: forumQueryKeys.notificationDetail({
            source: notification.source,
            identityKey: 'nodeseek:new-account',
            notificationId: notification.id,
            sessionEpoch: 0
          })
        })
      );
      expect(signal.aborted).toBe(false);
      await actResolveAndWait(pending, () => pending.promise, { confirmed: true });
      await waitFor(() => expect(view.queryByLabelText('重试已读状态')).toBeNull());
      expect(markRead).toHaveBeenCalledTimes(2);
    }
  );

  it('ignores an old canceled result and keeps a new confirmation when reconciliation fails', async () => {
    const old = Promise.withResolvers<{ confirmed: boolean; message?: string }>();
    const current = Promise.withResolvers<{ confirmed: boolean }>();
    const markRead = jest
      .fn<NotificationGateway['markRead']>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    const { navigation, view, runtime } = await renderReadLifecycle(markRead);
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
    await act(async () => navigation.navigate('Other'));
    await act(async () => navigation.goBack());
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(2));
    jest.mocked(runtime.refreshSnapshots).mockRejectedValue(new Error('snapshot offline'));
    await actResolveAndWait(current, () => current.promise, { confirmed: true });
    await actResolveAndWait(old, () => old.promise, { confirmed: false, message: 'old failure' });
    expect(view.queryByText('old failure')).toBeNull();
    expect(view.queryByLabelText('重试已读状态')).toBeNull();
    await act(async () => navigation.navigate('Other'));
    await act(async () => navigation.goBack());
    expect(markRead).toHaveBeenCalledTimes(2);
  });
  it('reconciles a written NodeSeek receipt without restarting the first linux.do unread GET', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

    let persisted: string | null = null;
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const linuxDoSnapshot = Promise.withResolvers<Response>();
    const linuxDoUnread = (count: number) =>
      jsonTextResponse({ current_user: { username: 'reader', grouped_unread_notifications: { 2: count } } });
    const linuxDoSignals: (AbortSignal | null | undefined)[] = [];
    let unread = 2;
    let markCalls = 0;
    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'linux.do' && parsed.pathname === '/session/current.json') {
        linuxDoSignals.push(init?.signal);
        if (linuxDoSignals.length === 1) return linuxDoSnapshot.promise;
        return linuxDoUnread(9);
      }
      if (parsed.pathname.endsWith('/unread-count')) {
        return jsonTextResponse({ atMe: 0, reply: unread, message: 0 });
      }
      if (parsed.pathname.endsWith('/markViewed')) {
        expect(init?.method).toBe('POST');
        markCalls++;
        unread = 1;
        return jsonTextResponse({ success: true });
      }
      return jsonTextResponse({ data: [] });
    });
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: createLoggedInSession('nodeseek', {
          currentUser: testForumUser('nodeseek', '41', 'reader')
        }),
        linuxdo: createLoggedInSession('linuxdo', {
          currentUser: testForumUser('linuxdo', '42', 'reader')
        })
      })
    );
    const navigationRef = createNavigationContainerRef<FocusTestStackParamList>();
    function Harness() {
      const runtime = useNotificationsRuntime({
        appActive: true,
        contentSourcesReady: true,
        enabledNotificationSources: ['nodeseek', 'linuxdo'],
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
      });
      return (
        <>
          <Text testID="unread-total">{runtime.unreadTotal}</Text>
          <NotificationRouteRuntimeProvider value={{ ...routeRuntime(runtime.gateway), ...runtime }}>
            <NavigationContainer ref={navigationRef}>
              <FocusTestStack.Navigator initialRouteName="Other">
                <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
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
    const nodeSeekUnreadKey = forumQueryKeys.notificationSnapshot({
      source: 'nodeseek',
      identityKey: 'nodeseek:41',
      sessionEpoch: 0
    });
    const view = await render(<Harness />, { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(linuxDoSignals).toHaveLength(1));
      await waitFor(() => expect(view.getByTestId('unread-total').props.children).toBe(2));
      expect(linuxDoSignals[0]?.aborted).toBe(false);
      await act(async () =>
        navigationRef.navigate('NotificationDetail', {
          notification: { ...notification, id: 'reply:known-writer', remoteReadId: '1', remoteGroup: 'reply-to-me' },
          identityKey: 'nodeseek:41'
        })
      );
      await waitFor(() => expect(markCalls).toBe(1));
      await waitFor(() =>
        expect(appQueryClient.getQueryData(nodeSeekUnreadKey)).toMatchObject({ snapshot: { total: 1 } })
      );
      expect(linuxDoSignals).toHaveLength(1);
      expect(linuxDoSignals[0]?.aborted).toBe(false);
      await actResolveAndWait(linuxDoSnapshot, () => linuxDoSnapshot.promise, linuxDoUnread(4));
      await waitFor(() => expect(view.getByTestId('unread-total').props.children).toBe(5));
    } finally {
      linuxDoSnapshot.resolve(linuxDoUnread(4));
      await view.unmount();
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => null);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async () => undefined);
    }
  });
});
