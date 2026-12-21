import { jsonTextResponse } from '../../helpers/jsonResponse';
import './mockMessageReplySheet';
import {
  renderWithQuery,
  notificationGateway,
  notification,
  type FocusTestStackParamList,
  FocusTestStack,
  routeRuntime,
  privateMessageRow
} from './notificationRouteFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { createNavigationContainerRef, NavigationContainer, StackActions } from '@react-navigation/native';
import { focusManager } from '@tanstack/react-query';
import { Text } from 'react-native';
import type { ForumNotification, NotificationMarkResult, NotificationPage } from '@/domain/notifications/models';
import { notificationPageError } from '@/domain/notifications/notificationQuality';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import { NotificationsRoute } from '@/features/notifications/NotificationRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { createNotificationGateway } from '@/sources/notificationGateway';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { act, fireEvent, waitFor } from '../render';
import { actAndWait } from '../../helpers/actAndWait';
import { privateConversationMessage, completeNotificationPage } from '../../helpers/notificationFixtures';
import { expectNoTexts } from '../checks';

describe('notification profile conversation', () => {
  type MessageRow = Omit<ReturnType<typeof privateMessageRow>, 'viewed'> & { viewed?: boolean | null };
  async function renderProfileConversation(
    initialRows: MessageRow[],
    firstMark: 'confirmed' | 'failure' | 'unconfirmed' = 'confirmed'
  ) {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    appQueryClient.clear();
    let rows = initialRows;
    const serverConfirmedIds = new Set<number>();
    const markAttempts: string[][] = [];
    const markSignals: (AbortSignal | undefined)[] = [];
    const markSettlements: Promise<NotificationMarkResult>[] = [];
    let markOutcome = firstMark;
    let nextMarkSettlement: Promise<void> | undefined;
    let nextReadBody: { promise: Promise<string>; started: () => void } | undefined;
    let failNextRead = false;
    let runtime: NotificationRouteRuntimeValue;
    const item: ForumNotification = privateConversationMessage('9', {
      source: 'nodeseek',
      id: 'conversation:9',
      actor: { id: '9', name: '张三' },
      title: '张三',
      unread: false
    });
    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/notification/message/with/9') {
        if (failNextRead) {
          failNextRead = false;
          return jsonTextResponse({ success: false, message: '会话暂不可用' }, { status: 503 });
        }
        const response = jsonTextResponse({ msgArray: rows });
        const delayed = nextReadBody;
        nextReadBody = undefined;
        if (delayed) {
          jest.spyOn(response, 'text').mockImplementationOnce(() => {
            delayed.started();
            return delayed.promise;
          });
        }
        return response;
      }
      if (path === '/api/notification/message/markViewed') {
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body)) as { messages: number[] };
        const settlement = nextMarkSettlement;
        nextMarkSettlement = undefined;
        await settlement;
        body.messages.forEach((id) => serverConfirmedIds.add(id));
        rows = rows.map((row) => (body.messages.includes(row.id) ? { ...row, viewed: true } : row));
        return jsonTextResponse({ success: true });
      }
      if (path === '/api/notification/unread-count') {
        return jsonTextResponse({
          atMe: 0,
          reply: 0,
          message: rows.filter((row) => !row.viewed && !serverConfirmedIds.has(row.id)).length
        });
      }
      throw new Error(`Unexpected private-message request: ${path}`);
    });
    const gateway = createNotificationGateway({
      privateWriteAllowed: (source, identityKey) =>
        source === 'nodeseek' &&
        runtime.identityKeys.nodeseek === identityKey &&
        runtime.activeSources.includes('nodeseek'),
      onSessionExpired: () => undefined,
      requestAccountRecheck: () => undefined,
      adapters: {
        ...notificationAdapters,
        nodeseek: {
          ...notificationAdapters.nodeseek,
          markRead: async (notification, detail, access) => {
            markAttempts.push([...(detail.unreadMessageIds || [])]);
            markSignals.push(access.signal);
            const settlement = markSettlements.shift();
            if (settlement) return settlement;
            const outcome = markOutcome;
            markOutcome = 'confirmed';
            if (outcome === 'failure') throw new Error('已读请求失败');
            if (outcome === 'unconfirmed') return { confirmed: false, message: '原站未确认已读' };
            return notificationAdapters.nodeseek.markRead(notification, detail, access);
          }
        }
      },
      privateAccessAllowed: (source, identityKey) =>
        source === 'nodeseek' &&
        runtime.identityKeys.nodeseek === identityKey &&
        runtime.activeSources.includes('nodeseek'),
      readAccess: async () => ({ identityKey: 'nodeseek:7', userId: '7', fetcher }),
      requestSessionEpoch: (source) => runtime.sessionEpochs[source],
      sourceAllowed: (source) => source === 'nodeseek'
    });
    const snapshots: number[] = [];
    runtime = {
      ...routeRuntime(gateway),
      identityKeys: { nodeseek: 'nodeseek:7' },
      identitySignature: 'nodeseek:7',
      refreshSnapshots: jest.fn(async () => {
        snapshots.push((await gateway.readUnreadSnapshot('nodeseek')).total);
        return [];
      })
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const tree = () => (
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer ref={navigation}>
          <FocusTestStack.Navigator initialRouteName="Other">
            <FocusTestStack.Screen name="Other">{() => <Text>个人主页</Text>}</FocusTestStack.Screen>
            <FocusTestStack.Screen name="NotificationDetail">
              {(props) => <NotificationDetailRoute navigation={props.navigation as never} route={props.route} />}
            </FocusTestStack.Screen>
            <FocusTestStack.Screen name="User">{() => <Text>对方个人主页</Text>}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );
    const view = await renderWithQuery(tree());
    return {
      view,
      navigation,
      item,
      snapshots,
      markAttempts,
      markSignals,
      get runtime() {
        return runtime;
      },
      queryKey: forumQueryKeys.notificationDetail({
        source: 'nodeseek',
        identityKey: 'nodeseek:7',
        notificationId: item.id,
        sessionEpoch: 0
      }),
      snapshotReads: () => fetcher.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/unread-count')).length,
      reads: () => fetcher.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/message/with/9')).length,
      marks: () =>
        fetcher.mock.calls
          .filter(([url]) => new URL(url).pathname.endsWith('/message/markViewed'))
          .map(([, init]) => init?.body),
      pauseNextMark: () => {
        const settlement = Promise.withResolvers<void>();
        nextMarkSettlement = settlement.promise;
        return settlement.resolve;
      },
      deferNextMarkResult: () => {
        const settlement = Promise.withResolvers<NotificationMarkResult>();
        markSettlements.push(settlement.promise);
        return settlement;
      },
      pauseNextRead: () => {
        const body = Promise.withResolvers<string>();
        const started = Promise.withResolvers<void>();
        nextReadBody = { promise: body.promise, started: started.resolve };
        return { started: started.promise, resolve: () => body.resolve(JSON.stringify({ msgArray: rows })) };
      },
      failNextRead: () => {
        failNextRead = true;
      },
      setNextMarkOutcome: (outcome: 'failure' | 'unconfirmed') => {
        markOutcome = outcome;
      },
      open: () =>
        act(async () => {
          navigation.dispatch(
            StackActions.push('NotificationDetail', { notification: item, identityKey: 'nodeseek:7' })
          );
        }),
      setRows: (next: MessageRow[]) => {
        rows = next;
      },
      updateRuntime: (changes: Partial<NotificationRouteRuntimeValue>) => {
        runtime = { ...runtime, ...changes };
        return view.rerender(tree());
      }
    };
  }

  it.each([
    { label: '私信 20', rows: [privateMessageRow(20, true)] },
    { label: '暂无私信', rows: [] }
  ])('does not reconcile unread snapshots without a mark write ($label)', async ({ label, rows }) => {
    const conversation = await renderProfileConversation(rows);
    try {
      await conversation.open();
      await waitFor(() => expect(conversation.view.getByText(label)).toBeTruthy());
      expect(conversation.reads()).toBe(1);
      expect(conversation.markAttempts).toEqual([]);
      expect(conversation.marks()).toEqual([]);
      expect(conversation.runtime.refreshSnapshots).not.toHaveBeenCalled();
      expect(conversation.snapshotReads()).toBe(0);
    } finally {
      await conversation.view.unmount();
    }
  });

  it('keeps a message with unknown read status visible and checks it before any write (NOTIFY-02)', async () => {
    const conversation = await renderProfileConversation([{ ...privateMessageRow(20), viewed: null }]);
    const { view, markAttempts, setRows } = conversation;
    try {
      await conversation.open();
      await waitFor(() => expect(view.getByText('私信 20')).toBeTruthy());
      expect(markAttempts).toEqual([]);
      setRows([privateMessageRow(20, true)]);
      await fireEvent.press(view.getByLabelText('重试已读状态'));
      await waitFor(() => expect(view.queryByLabelText('重试已读状态')).toBeNull());
      expect(conversation.reads()).toBe(2);
      expect(markAttempts).toEqual([]);
    } finally {
      await view.unmount();
    }
  });

  it('does not confirm a lost read receipt from missing viewed data, and only marks known incoming IDs (NOTIFY-02)', async () => {
    const conversation = await renderProfileConversation([privateMessageRow(20)], 'unconfirmed');
    const { view, markAttempts, setRows } = conversation;
    const retry = () => fireEvent.press(view.getByLabelText('重试已读状态'));
    try {
      await conversation.open();
      await waitFor(() => expect(view.getByLabelText('重试已读状态')).toBeTruthy());
      setRows([{ ...privateMessageRow(20), viewed: undefined }]);
      await retry();
      await waitFor(() => expect(conversation.reads()).toBe(2));
      expect(markAttempts).toEqual([['20']]);
      expect(view.getByLabelText('重试已读状态')).toBeTruthy();
      setRows([{ ...privateMessageRow(20), viewed: null }, privateMessageRow(21)]);
      await retry();
      await waitFor(() => expect(conversation.marks()).toEqual([JSON.stringify({ messages: [21] })]));
      expect(view.getByLabelText('重试已读状态')).toBeTruthy();
      setRows([privateMessageRow(20, true), privateMessageRow(21, true)]);
      await retry();
      await waitFor(() => expect(view.queryByLabelText('重试已读状态')).toBeNull());
      expect(markAttempts).toEqual([['20'], ['21']]);
    } finally {
      await view.unmount();
    }
  });

  it('reads the latest same-account conversation when reopening it from a cached profile route', async () => {
    expect(appQueryClient.getDefaultOptions().queries?.refetchOnMount).toBe(false);
    const conversation = await renderProfileConversation([privateMessageRow(20, true)]);
    await conversation.open();
    await waitFor(() => expect(conversation.view.getByText('私信 20')).toBeTruthy());
    expect(conversation.reads()).toBe(1);
    await act(async () => conversation.navigation.goBack());
    await waitFor(() => expect(conversation.navigation.getCurrentRoute()?.name).toBe('Other'));
    expect(appQueryClient.getQueryData(conversation.queryKey)).toBeDefined();
    conversation.setRows([privateMessageRow(20, true), privateMessageRow(21, true)]);

    await conversation.open();
    await waitFor(() => expect(conversation.view.getByText('私信 21')).toBeTruthy());
    expect(conversation.reads()).toBe(2);
    expect(conversation.marks()).toEqual([]);
  });

  it('hides the retry when a private message is already read and still marks a newly arrived message', async () => {
    const conversation = await renderProfileConversation([privateMessageRow(20, false)], 'unconfirmed');
    await conversation.open();
    await waitFor(() => expect(conversation.view.getByLabelText('重试已读状态')).toBeTruthy());
    await act(async () => conversation.navigation.goBack());
    conversation.setRows([privateMessageRow(20, true)]);
    await conversation.open();
    await waitFor(() => expect(conversation.reads()).toBe(2));
    await waitFor(() => expect(conversation.view.queryByLabelText('重试已读状态')).toBeNull());
    expect(conversation.markAttempts).toEqual([['20']]);
    conversation.setRows([privateMessageRow(20, true), privateMessageRow(21, false)]);
    await actAndWait(() => appQueryClient.invalidateQueries({ queryKey: conversation.queryKey }));
    await waitFor(() => expect(conversation.markAttempts).toEqual([['20'], ['21']]));
  });

  it('marks only new private messages on reopening and keeps the old unknown IDs for manual retry', async () => {
    const conversation = await renderProfileConversation([privateMessageRow(20, false)], 'unconfirmed');
    await conversation.open();
    await waitFor(() => expect(conversation.view.getByLabelText('重试已读状态')).toBeTruthy());
    expect(conversation.markAttempts).toEqual([['20']]);
    await act(async () => conversation.navigation.goBack());
    await waitFor(() => expect(conversation.navigation.getCurrentRoute()?.name).toBe('Other'));
    conversation.setRows([privateMessageRow(20, false), privateMessageRow(21, false)]);
    await conversation.open();
    await waitFor(() => expect(conversation.markAttempts).toHaveLength(2));
    expect(conversation.markAttempts).toEqual([['20'], ['21']]);
    await fireEvent.press(await conversation.view.findByLabelText('重试已读状态'));
    await waitFor(() => expect(conversation.markAttempts).toEqual([['20'], ['21'], ['20']]));
    await waitFor(() => expect(conversation.view.queryByLabelText('重试已读状态')).toBeNull());
  });

  it('loads the active page when moving directly between two views of the same conversation', async () => {
    const conversation = await renderProfileConversation([privateMessageRow(20, true)]);
    const firstRead = conversation.pauseNextRead();
    try {
      await conversation.open();
      await firstRead.started;
      const firstKey = conversation.navigation.getCurrentRoute()?.key;
      await conversation.open();
      expect(conversation.navigation.getCurrentRoute()?.key).not.toBe(firstKey);
      await act(async () => firstRead.resolve());
      await waitFor(() => expect(conversation.view.getByText('私信 20')).toBeTruthy());
    } finally {
      firstRead.resolve();
      await conversation.view.unmount();
    }
  });

  it('shows conversation messages only after a read for the current session', async () => {
    const conversation = await renderProfileConversation([privateMessageRow(20, true)]);
    await conversation.open();
    await waitFor(() => expect(conversation.view.getByText('私信 20')).toBeTruthy());
    const currentRead = conversation.pauseNextRead();
    try {
      conversation.setRows([privateMessageRow(21, true)]);
      await conversation.updateRuntime({ sessionEpochs: { ...conversation.runtime.sessionEpochs, nodeseek: 1 } });
      expect(conversation.view.queryByText('私信 20')).toBeNull();
      await currentRead.started;
      await act(async () => currentRead.resolve());
      await waitFor(() => expect(conversation.view.getByText('私信 21')).toBeTruthy());
    } finally {
      currentRead.resolve();
      await conversation.view.unmount();
    }
  });

  it('opens the conversation participant from the native header with the canonical source and user id', async () => {
    const conversation = await renderProfileConversation([privateMessageRow(20, true)]);
    await conversation.open();
    await waitFor(() => expect(conversation.view.getByText('私信 20')).toBeTruthy());
    const participant = conversation.view.getByRole('button', { name: '查看 张三 的主页' });
    expect(conversation.view.queryByText('查看对方主页')).toBeNull();
    await fireEvent.press(participant);
    await waitFor(() => expect(conversation.view.getByText('对方个人主页')).toBeTruthy());
    expect(conversation.navigation.getCurrentRoute()).toMatchObject({
      name: 'User',
      params: { user: { source: 'nodeseek', id: '9', displayName: '张三', url: 'https://www.nodeseek.com/space/9' } }
    });
    expect(conversation.marks()).toEqual([]);
  });

  it.each(['confirmed', 'failure', 'unconfirmed'] as const)(
    'marks newly read profile conversation ids after %s without repeating an attempted batch',
    async (firstMark) => {
      const conversation = await renderProfileConversation([privateMessageRow(20)], firstMark);
      await conversation.open();
      await waitFor(() => expect(conversation.view.getByText('私信 20')).toBeTruthy());
      expect(conversation.item.unread).toBe(false);
      expect(conversation.item.remoteGroup).toBeUndefined();
      if (firstMark !== 'confirmed') {
        await waitFor(() => expect(conversation.view.getByLabelText('重试已读状态')).toBeTruthy());
        await act(async () => appQueryClient.invalidateQueries({ queryKey: conversation.queryKey }));
        expect(conversation.markAttempts).toEqual([['20']]);
        expect(conversation.marks()).toEqual([]);

        conversation.setRows([privateMessageRow(20), privateMessageRow(21)]);
        await act(async () => appQueryClient.invalidateQueries({ queryKey: conversation.queryKey }));
        await waitFor(() => expect(conversation.marks()).toEqual([JSON.stringify({ messages: [21] })]));
        await waitFor(() => expect(conversation.snapshots.at(-1)).toBe(1));
        expect(conversation.view.getByText('部分消息的已读状态未确认')).toBeTruthy();
        expect(conversation.view.getByLabelText('重试已读状态')).toBeTruthy();
        expect(conversation.markAttempts).toEqual([['20'], ['21']]);

        const resumeMark = conversation.pauseNextMark();
        await fireEvent.press(conversation.view.getByLabelText('重试已读状态'));
        await fireEvent.press(conversation.view.getByLabelText('重试已读状态'));
        await waitFor(() => expect(conversation.markAttempts).toEqual([['20'], ['21'], ['20']]));
        expect(conversation.marks()).toEqual([JSON.stringify({ messages: [21] }), JSON.stringify({ messages: [20] })]);
        await act(async () => resumeMark());
        await waitFor(() => expect(conversation.snapshots.at(-1)).toBe(0));
        expect(conversation.view.queryByLabelText('重试已读状态')).toBeNull();
        return;
      }
      await waitFor(() => expect(conversation.marks()).toEqual([JSON.stringify({ messages: [20] })]));
      await waitFor(() => expect(conversation.snapshots.at(-1)).toBe(0));

      conversation.setRows([privateMessageRow(20)]);
      await act(async () => appQueryClient.invalidateQueries({ queryKey: conversation.queryKey }));
      expect(conversation.marks()).toEqual([JSON.stringify({ messages: [20] })]);
      conversation.setRows([privateMessageRow(20), privateMessageRow(21)]);
      await act(async () => appQueryClient.invalidateQueries({ queryKey: conversation.queryKey }));
      await waitFor(() =>
        expect(conversation.marks()).toEqual([JSON.stringify({ messages: [20] }), JSON.stringify({ messages: [21] })])
      );
      await waitFor(() => expect(conversation.snapshots.at(-1)).toBe(0));
    }
  );

  it.each(['failure', 'unconfirmed'] as const)(
    'keeps a current private-message retry attempted after an old canceled retry settles and the current ends in %s',
    async (outcome) => {
      focusManager.setFocused(true);
      const conversation = await renderProfileConversation([privateMessageRow(20)], 'failure');
      await conversation.open();
      await waitFor(() => expect(conversation.view.getByLabelText('重试已读状态')).toBeTruthy());
      const retryA = conversation.deferNextMarkResult();
      await fireEvent.press(conversation.view.getByLabelText('重试已读状态'));
      await waitFor(() => expect(conversation.markAttempts).toHaveLength(2));
      const signalA = conversation.markSignals[1];
      expect(signalA?.aborted).toBe(false);

      await act(async () => conversation.navigation.navigate('Other'));
      expect(signalA?.aborted).toBe(true);
      const retryB = conversation.deferNextMarkResult();
      await act(async () => conversation.navigation.goBack());
      await waitFor(() => expect(conversation.view.getByLabelText('重试已读状态')).toBeTruthy());
      await fireEvent.press(conversation.view.getByLabelText('重试已读状态'));
      await waitFor(() => expect(conversation.markAttempts).toHaveLength(3));
      expect(conversation.markSignals[2]?.aborted).toBe(false);

      await act(async () => {
        retryA.reject(new Error('旧重试迟到失败'));
        await retryA.promise.catch(() => undefined);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(conversation.markSignals[2]?.aborted).toBe(false);
      expect(conversation.view.getByLabelText('重试已读状态')).toBeDisabled();
      await act(async () => {
        if (outcome === 'failure') retryB.reject(new Error('当前重试失败'));
        else retryB.resolve({ confirmed: false, message: '当前重试未确认' });
        await retryB.promise.catch(() => undefined);
      });
      const currentNotice = outcome === 'failure' ? '已读状态未更新：当前重试失败' : '当前重试未确认';
      expect(await conversation.view.findByText(currentNotice)).toBeVisible();
      expect(conversation.markAttempts).toEqual([['20'], ['20'], ['20']]);
      expect(conversation.marks()).toEqual([]);

      const retry = conversation.view.getByLabelText('重试已读状态');
      expect(retry).toBeEnabled();
      await fireEvent.press(retry);
      await waitFor(() => expect(conversation.marks()).toEqual([JSON.stringify({ messages: [20] })]));
      await waitFor(() => expect(conversation.snapshots.at(-1)).toBe(0));
    }
  );

  it('marks newly arrived conversation ids after the previous read attempt finishes', async () => {
    const conversation = await renderProfileConversation([privateMessageRow(20)]);
    const finishFirstMark = conversation.pauseNextMark();
    try {
      await conversation.open();
      await waitFor(() => expect(conversation.marks()).toEqual([JSON.stringify({ messages: [20] })]));
      conversation.setRows([privateMessageRow(20), privateMessageRow(21)]);
      await act(async () => appQueryClient.invalidateQueries({ queryKey: conversation.queryKey }));
      await waitFor(() => expect(conversation.view.getByText('私信 21')).toBeTruthy());
      expect(conversation.markAttempts).toEqual([['20']]);

      await act(async () => finishFirstMark());
      await waitFor(() =>
        expect(conversation.marks()).toEqual([JSON.stringify({ messages: [20] }), JSON.stringify({ messages: [21] })])
      );
      await waitFor(() => expect(conversation.snapshots.at(-1)).toBe(0));
      expect(conversation.markAttempts).toEqual([['20'], ['21']]);
      expect(conversation.view.queryByLabelText('重试已读状态')).toBeNull();
    } finally {
      await act(async () => finishFirstMark());
      await conversation.view.unmount();
      appQueryClient.clear();
    }
  });

  it('does not mark unread private messages when a pending foreground read finishes in the background', async () => {
    focusManager.setFocused(true);
    const conversation = await renderProfileConversation([privateMessageRow(20)]);
    const read = conversation.pauseNextRead();
    try {
      await conversation.open();
      await act(async () => read.started);
      await act(async () => focusManager.setFocused(false));
      await act(async () => read.resolve());
      await waitFor(() => expect(conversation.view.getByText('私信 20')).toBeTruthy());
      await act(async () => jest.advanceTimersByTimeAsync(0));
      expect(conversation.markAttempts).toEqual([]);
      expect(conversation.marks()).toEqual([]);

      await act(async () => focusManager.setFocused(true));
      await waitFor(() => expect(conversation.reads()).toBe(2));
      await waitFor(() => expect(conversation.marks()).toEqual([JSON.stringify({ messages: [20] })]));
      await waitFor(() => expect(conversation.snapshots.at(-1)).toBe(0));

      conversation.setRows([privateMessageRow(20, true), privateMessageRow(21)]);
      conversation.setNextMarkOutcome('failure');
      await act(async () => appQueryClient.invalidateQueries({ queryKey: conversation.queryKey }));
      await waitFor(() => expect(conversation.view.getByLabelText('重试已读状态')).toBeTruthy());
      const retry = conversation.deferNextMarkResult();
      await fireEvent.press(conversation.view.getByLabelText('重试已读状态'));
      await waitFor(() => expect(conversation.markAttempts).toEqual([['20'], ['21'], ['21']]));
      const retrySignal = conversation.markSignals[2];
      await act(async () => focusManager.setFocused(false));
      expect(retrySignal?.aborted).toBe(true);
      conversation.failNextRead();
      await act(async () => focusManager.setFocused(true));
      await waitFor(() => expect(appQueryClient.getQueryState(conversation.queryKey)?.status).toBe('error'));
      expect(conversation.view.getByLabelText('重试已读状态').props.accessibilityState.disabled).toBe(false);

      await act(async () => retry.resolve({ confirmed: false, message: '已取消的重试' }));
      await fireEvent.press(conversation.view.getByLabelText('重试已读状态'));
      await waitFor(() =>
        expect(conversation.marks()).toEqual([JSON.stringify({ messages: [20] }), JSON.stringify({ messages: [21] })])
      );
      await waitFor(() => expect(conversation.snapshots.at(-1)).toBe(0));
    } finally {
      await conversation.view.unmount();
      appQueryClient.clear();
      focusManager.setFocused(true);
    }
  });

  it('polls only the focused accessible foreground NodeSeek conversation every minute', async () => {
    focusManager.setFocused(true);
    const conversation = await renderProfileConversation([privateMessageRow(20, true)]);
    try {
      await conversation.open();
      await waitFor(() => expect(conversation.view.getByText('私信 20')).toBeTruthy());
      conversation.setRows([privateMessageRow(20, true), privateMessageRow(21)]);
      const initialReads = conversation.reads();
      await act(async () => jest.advanceTimersByTimeAsync(60_001));
      expect(conversation.reads()).toBeGreaterThan(initialReads);
      expect(conversation.view.getByText('私信 21')).toBeTruthy();
      expect(conversation.marks()).toEqual([JSON.stringify({ messages: [21] })]);

      await act(async () => focusManager.setFocused(false));
      const foregroundReads = conversation.reads();
      await act(async () => jest.advanceTimersByTimeAsync(120_001));
      expect(conversation.reads()).toBe(foregroundReads);
      await act(async () => focusManager.setFocused(true));
      await waitFor(() => expect(conversation.reads()).toBeGreaterThan(foregroundReads));

      await act(async () => conversation.navigation.navigate('Other'));
      await waitFor(() => expect(conversation.navigation.getCurrentRoute()?.name).toBe('Other'));
      const hiddenReads = conversation.reads();
      await act(async () => jest.advanceTimersByTimeAsync(120_001));
      expect(conversation.reads()).toBe(hiddenReads);
      await act(async () => conversation.navigation.goBack());
      await waitFor(() => expect(conversation.reads()).toBeGreaterThan(hiddenReads));

      await conversation.updateRuntime({ activeSources: [] });
      const pendingReads = conversation.reads();
      await act(async () => jest.advanceTimersByTimeAsync(120_001));
      expect(conversation.reads()).toBe(pendingReads);
      await conversation.updateRuntime({ activeSources: ['nodeseek'] });
      await waitFor(() => expect(conversation.reads()).toBeGreaterThan(pendingReads));

      const readBlock = sourceErrorFromUnknown('nodeseek', { kind: 'verification-required', message: '请完成验证' });
      await conversation.updateRuntime({ getReadBlock: () => readBlock });
      const pausedReads = conversation.reads();
      await act(async () => jest.advanceTimersByTimeAsync(120_001));
      expect(conversation.reads()).toBe(pausedReads);
      await conversation.updateRuntime({ getReadBlock: () => undefined });

      await conversation.updateRuntime({
        identityKeys: { nodeseek: 'nodeseek:8' },
        identitySignature: 'nodeseek:8'
      });
      const previousOwnerReads = conversation.reads();
      await act(async () => jest.advanceTimersByTimeAsync(120_001));
      expect(conversation.reads()).toBe(previousOwnerReads);
      expect(conversation.marks()).toEqual([JSON.stringify({ messages: [21] })]);
    } finally {
      await conversation.view.unmount();
      appQueryClient.clear();
      jest.useRealTimers();
      focusManager.setFocused(true);
    }
  });

  it.each(['nodeseek', 'all'] as const)(
    'keeps partial %s messages and same-account cached rows on invalid retries',
    async (source) => {
      let page: NotificationPage = {
        quality: 'complete',
        items: [notification],
        cursor: null,
        hasMore: false,
        historyNotice: '仅提供近期消息'
      };
      const readPage = jest.fn(async () => page);
      const gateway = notificationGateway({
        getCategories: jest.fn(async () => [{ id: 'all', label: '全部' }]),
        listPage: readPage,
        listAllPage: jest.fn(async () => {
          const result = await readPage();
          const error = notificationPageError(result.quality);
          return {
            items: result.quality === 'invalid' ? [] : result.items,
            qualities: { nodeseek: result.quality },
            errors: error ? { nodeseek: sourceErrorFromUnknown('nodeseek', error) } : {},
            nextCursors: { nodeseek: null },
            hasMore: false
          };
        })
      });
      const runtime = routeRuntime(gateway);
      const tree = (value = runtime) => (
        <NotificationRouteRuntimeProvider value={value}>
          <NavigationContainer>
            <NotificationsRoute
              navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
              route={{ key: 'notifications', name: 'notifications', params: source === 'all' ? undefined : { source } }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
      const view = await renderWithQuery(tree());
      await waitFor(() => expect(view.getByText('旧账号消息')).toBeTruthy());
      if (source !== 'all') expect(view.getByText('仅提供近期消息')).toBeTruthy();
      page = { ...page, quality: 'partial', items: [{ ...notification, title: '部分有效消息' }] };
      await fireEvent.press(view.getByTestId('notification-list-refresh'));
      await waitFor(() => expect(view.getByText('部分有效消息')).toBeTruthy());
      expect(view.getByRole('button', { name: '重试 NodeSeek' })).toBeTruthy();
      page = { ...page, quality: 'invalid', items: [] };
      await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
      await waitFor(() => expect(view.getByText(/消息内容无法解析，请重试/)).toBeTruthy());
      expect(view.getByText('部分有效消息')).toBeTruthy();
      if (source !== 'all') expect(view.getByText('仅提供近期消息')).toBeTruthy();
      page = completeNotificationPage([{ ...notification, title: '恢复后的消息' }]);
      await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
      await waitFor(() => expect(view.getByText('恢复后的消息')).toBeTruthy());
      expect(view.queryByRole('button', { name: '重试 NodeSeek' })).toBeNull();
      expect(view.queryByText('仅提供近期消息')).toBeNull();
      page = { ...page, quality: 'invalid', items: [] };
      await fireEvent.press(view.getByTestId('notification-list-refresh'));
      await waitFor(() => expect(view.getByRole('button', { name: '重试 NodeSeek' })).toBeTruthy());
      expect(view.getByText('恢复后的消息')).toBeTruthy();
      const newAccountRead = Promise.withResolvers<NotificationPage>();
      readPage.mockReturnValueOnce(newAccountRead.promise);
      await view.rerender(
        tree({
          ...runtime,
          identityKeys: { nodeseek: 'nodeseek:another-account' },
          identitySignature: 'nodeseek:another-account'
        })
      );
      expectNoTexts(view, '恢复后的消息', '部分有效消息');
      await act(async () => newAccountRead.resolve(page));
      await waitFor(() => expect(view.getByText(/消息内容无法解析，请重试/)).toBeTruthy());
      expectNoTexts(view, '恢复后的消息', '部分有效消息');
    }
  );
});
