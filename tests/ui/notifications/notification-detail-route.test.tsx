import { jsonTextResponse } from '../../helpers/jsonResponse';
import './mockMessageReplySheet';
import {
  notificationGateway,
  mockListNavigationProps,
  mockDetailNavigationProps,
  notification,
  notificationDetailTree,
  detailNavigation,
  type FocusTestStackParamList,
  FocusTestStack,
  linuxDoDetailTree,
  MutableNotificationRuntime,
  routeRuntime
} from './notificationRouteFixture';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { NodeSeekNotificationSearchIncomplete } from '@/domain/forum/replySearchContinuation';
import { createSiteSessionStates } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { createNavigationContainerRef, NavigationContainer, StackActions } from '@react-navigation/native';
import { focusManager } from '@tanstack/react-query';
import { Linking, Text } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import type { ForumNotification } from '@/domain/notifications/models';
import type { Topic } from '@/domain/forum/models';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { notificationSources } from '@/domain/forum/sourceCatalog';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import { NotificationsRoute } from '@/features/notifications/NotificationRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { observePrivateProgress, privateTopicReadTarget } from '@/features/notifications/notificationReadReceipt';
import { appQueryClient, forumQueryKeys, forumWriteReceiptKeys } from '@/platform/query/serverState';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import type { NotificationAdapter, NotificationAdapterAccess } from '@/sources/notificationAdapter';
import { createNotificationGateway } from '@/sources/notificationGateway';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { pressTexts, act, fireEvent, render, waitFor, within } from '../render';
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { completeNotificationPage } from '../../helpers/notificationFixtures';
import { expectCalledOnce, expectNoCalls, expectNoLabels, expectTexts } from '../checks';
import { createTestTopic } from '../../helpers/topicFixtures';

type NotificationGateway = NotificationRouteRuntimeValue['gateway'];

describe('notification detail route', () => {
  it.each([true, false])('only marks empty chat history read for a remote notification (%s)', async (single) => {
    const item: ForumNotification = {
      source: 'linuxdo',
      id: single ? '551' : 'chat-channel:71',
      ...(single ? { remoteReadId: '551' } : {}),
      kind: 'chat',
      actor: { name: 'Bob' },
      title: 'Bob',
      createdAt: null,
      unread: true,
      target: { type: 'chat-channel', channelId: '71', channelType: 'direct' }
    };
    const loadDetail = jest.fn(async () => ({
      notification: item,
      title: 'Bob',
      messages: [],
      messageHistory: { olderCursor: null }
    }));
    const markRead = jest.fn(async () => ({ confirmed: true }));
    const runtime = {
      ...routeRuntime(notificationGateway({ loadDetail, markRead })),
      activeSources: ['linuxdo' as const],
      identityKeys: { linuxdo: 'linuxdo:7' }
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(linuxDoDetailTree(runtime, item, navigation), { wrapper: QueryTestWrapper });
    expect(await view.findByText('暂无聊天消息')).toBeTruthy();
    if (single) await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
    else expect(markRead).not.toHaveBeenCalled();
  });

  it('keeps an unknown chat receipt for the same latest message but advances to a new message in the channel', async () => {
    const item: ForumNotification = {
      source: 'linuxdo',
      id: 'chat-channel:71',
      kind: 'chat',
      actor: { name: 'Bob' },
      title: 'Bob',
      createdAt: null,
      unread: true,
      target: { type: 'chat-channel', channelType: 'direct', channelId: '71' }
    };
    let latest = '15';
    const loadDetail = jest.fn(async () => ({
      notification: item,
      title: 'Bob',
      messages: [{ id: latest, author: 'Bob', contentText: '聊天消息 ' + latest, createdAt: null }],
      messageHistory: { olderCursor: null }
    }));
    const markRead = jest
      .fn<NotificationGateway['markRead']>()
      .mockResolvedValueOnce({ confirmed: false })
      .mockResolvedValue({ confirmed: true });
    const runtime = {
      ...routeRuntime(notificationGateway({ loadDetail, markRead })),
      activeSources: ['linuxdo' as const],
      identityKeys: { linuxdo: 'linuxdo:7' }
    };
    const open = () =>
      render(linuxDoDetailTree(runtime, item, createNavigationContainerRef<FocusTestStackParamList>()), {
        wrapper: QueryTestWrapper
      });
    const first = await open();
    expect(await first.findByLabelText('重试已读状态')).toBeTruthy();
    await first.unmount();
    const again = await open();
    await waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(2));
    expect(await again.findByLabelText('重试已读状态')).toBeTruthy();
    expect(markRead).toHaveBeenCalledTimes(1);
    await again.unmount();
    latest = '16';
    const next = await open();
    expect(await next.findByText('聊天消息 16')).toBeTruthy();
    await waitFor(() =>
      expect(markRead.mock.calls.map(([, detail]) => detail.messages?.at(-1)?.id)).toEqual(['15', '16'])
    );
    expect(next.queryByLabelText('重试已读状态')).toBeNull();
  });

  it.each(['chat', 'system'] as const)(
    'renders %s chat bubbles, loads history, and keeps a rejected reply draft',
    async (kind) => {
      const item: ForumNotification = {
        source: 'linuxdo',
        id: kind === 'system' ? '551' : 'chat-channel:71',
        ...(kind === 'system' ? { remoteReadId: '551' } : {}),
        kind,
        actor: { name: 'Bob' },
        title: 'Bob',
        createdAt: null,
        unread: true,
        target: { type: 'chat-channel', channelType: 'direct', channelId: '71' }
      };
      let sent = false;
      const loadDetail = jest.fn(async () => ({
        notification: item,
        title: 'Bob',
        messages: [
          { id: '15', author: 'Bob', contentText: '当前聊天消息', createdAt: null, mine: false },
          ...(sent
            ? [{ id: '16', author: 'Alice', contentText: '这个回复是一条草稿', createdAt: null, mine: true }]
            : [])
        ],
        messageHistory: { olderCursor: '15' },
        reply: { format: 'plain-text' as const }
      }));
      const loadEarlierMessages = jest.fn<NotificationGateway['loadEarlierMessages']>(async () => ({
        messages: [{ id: '12', author: 'Bob', contentText: '更早的聊天消息', createdAt: null, mine: false }],
        olderCursor: null
      }));
      const markRead = jest.fn(async () => ({ confirmed: true }));
      const replyToConversation = jest
        .fn<NotificationGateway['replyToConversation']>()
        .mockRejectedValueOnce(Object.assign(new Error('回复校验未通过'), { serverRejected: true }))
        .mockImplementationOnce(async () => {
          sent = true;
          return { confirmed: true };
        });
      const runtime = {
        ...routeRuntime(
          notificationGateway({
            loadDetail,
            loadEarlierMessages,
            markRead,
            replyToConversation
          })
        ),
        activeSources: ['linuxdo' as const],
        identityKeys: { linuxdo: 'linuxdo:7' }
      };
      const publish = React.createRef<((value: NotificationRouteRuntimeValue) => void) | null>();
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const view = await render(
        <MutableNotificationRuntime
          initial={runtime}
          publish={publish}
          tree={(value) => linuxDoDetailTree(value, item, navigation)}
        />,
        { wrapper: QueryTestWrapper }
      );
      expect(await view.findByText('当前聊天消息')).toBeTruthy();
      expect(view.getByTestId('notification-message-15')).toBeTruthy();
      expect(view.queryByText('系统通知由原站提供为只读。')).toBeNull();
      expect(view.queryByTestId('linuxdo-chat-webview')).toBeNull();
      await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
      await fireEvent.press(view.getByLabelText('加载更早消息'));
      expect(await view.findByText('更早的聊天消息')).toBeTruthy();
      expect(loadEarlierMessages).toHaveBeenCalledWith(item, '15', 'linuxdo:7', expect.anything(), 0);

      await fireEvent.press(view.getByLabelText('回复聊天'));
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), '这个回复是一条草稿');
      await fireEvent.press(view.getByLabelText('测试发送私信'));
      expect(await view.findByText('回复校验未通过')).toBeTruthy();
      expect(view.getByLabelText('私信回复内容').props.value).toBe('这个回复是一条草稿');
      await fireEvent.press(view.getByLabelText('测试发送私信'));
      expect(await view.findByTestId('notification-message-16')).toBeTruthy();
      expect(replyToConversation).toHaveBeenCalledTimes(2);
      expect(replyToConversation).toHaveBeenLastCalledWith(
        item,
        '这个回复是一条草稿',
        'linuxdo:7',
        expect.anything(),
        expect.anything(),
        runtime.sessionEpochs.linuxdo
      );
      await act(async () => publish.current?.({ ...runtime, identityKeys: { linuxdo: 'linuxdo:8' } }));
      expect(view.queryByText('当前聊天消息')).toBeNull();
      expect(view.queryByLabelText('回复聊天')).toBeNull();
    }
  );

  it('shows chat thread summaries without issuing a read receipt or offering to reply, page or retry marking', async () => {
    const fetcher = jest.fn<Fetcher>(async (url) => {
      expect(new URL(url).pathname).toBe('/notifications');
      return Response.json({
        notifications: [
          {
            id: 551,
            notification_type: 40,
            title: '讨论串通知',
            read: false,
            data: { chat_channel_id: 71, chat_thread_id: 82, chat_message_id: 102, excerpt: '讨论串摘要' }
          }
        ]
      });
    });
    const access = { identityKey: 'linuxdo:7', userId: 'alice', fetcher };
    const page = await notificationAdapters.linuxdo.listPage(access);
    const item = page.items[0]!;
    const loadDetail = jest.fn(() => notificationAdapters.linuxdo.loadDetail(item, access));
    const markRead = jest.fn(async () => ({ confirmed: false }));
    const runtime: NotificationRouteRuntimeValue = {
      ...routeRuntime(notificationGateway({ loadDetail, markRead })),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: access.identityKey },
      identitySignature: access.identityKey
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(linuxDoDetailTree(runtime, item, navigation), { wrapper: QueryTestWrapper });

    await view.findByText('讨论串摘要');
    expectTexts(view, '发来讨论串消息', '此通知仅显示摘要。请前往原站查看讨论串或回复。');
    expect(view.queryByTestId('notification-reply-dock')).toBeNull();
    expectNoLabels(view, '加载更早消息', '加载更新消息');
    expect(mockDetailNavigationProps.onRetryMark).toBeUndefined();
    expect(markRead).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  function privateTopicReads(fetcher?: Fetcher) {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

    focusManager.setFocused(true);
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      id: 'private-topic:201',
      kind: 'private-message',
      target: { type: 'private-conversation', conversationId: '201' }
    };
    let lastRead = 1;
    let reads = 0;
    let sessionEpoch = 0;
    const markRead = jest.fn<typeof notificationAdapters.linuxdo.markRead>().mockResolvedValue({ confirmed: true });
    if (fetcher) markRead.mockImplementation(notificationAdapters.linuxdo.markRead);
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        linuxdo: {
          ...notificationAdapters.linuxdo,
          loadDetail: async (current) => ({
            notification: current,
            title: '私信 ' + ++reads,
            topic: createTestTopic('linuxdo', '201', { isPrivateMessage: true }),
            privateLastReadPostNumber: lastRead,
            messages: [2, 3].map((postNumber) => ({
              id: String(postNumber),
              postNumber,
              contentText: '正文',
              createdAt: null,
              author: '用户'
            })),
            reply: { format: 'markdown' }
          }),
          markRead
        }
      },
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher }),
      requestSessionEpoch: () => sessionEpoch,
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo' as const],
      identityKeys: { linuxdo: 'linuxdo:7' }
    };
    return {
      markRead,
      writes: () => markRead.mock.calls.map((args) => Object.keys(args[3]!.timings)),
      async open(readThrough = 1, unread = true, epoch = 0, notificationId?: string) {
        lastRead = readThrough;
        sessionEpoch = epoch;
        const title = '私信 ' + (reads + 1);
        const nav = createNavigationContainerRef<FocusTestStackParamList>();
        const session = { ...runtime, sessionEpochs: { ...runtime.sessionEpochs, linuxdo: epoch } };
        const view = await render(
          linuxDoDetailTree(
            session,
            {
              ...item,
              unread,
              ...(notificationId ? { id: `private-notification:${notificationId}`, remoteReadId: notificationId } : {})
            },
            nav
          ),
          { wrapper: QueryTestWrapper }
        );
        await view.findByLabelText('回复私信');
        await waitFor(() => expect(mockDetailNavigationProps.detail?.title).toBe(title));
        expect(mockDetailNavigationProps.detail?.privateLastReadPostNumber).toBe(readThrough);
        return view;
      },
      setLastRead(floor: number) {
        lastRead = floor;
      },
      see: (...floors: number[]) =>
        act(async () => {
          mockDetailNavigationProps.onPrivateVisiblePosts!(floors);
          await jest.advanceTimersByTimeAsync(1050);
        })
    };
  }

  it.each(['all', 'messages'])(
    'retains a lost notification read receipt when reopening the same delivery via %s',
    async (menu) => {
      const row = {
        id: 8315,
        notification_type: 6,
        read: false,
        created_at: '2026-08-03T10:01:00Z',
        topic_id: 202,
        post_number: 2,
        fancy_title: 'Message',
        acting_user_name: 'Carol',
        data: {}
      };
      const writes: string[] = [];
      const fetcher: Fetcher = async (input, init) => {
        const path = new URL(input).pathname;
        const req = prepareRequestToSend(init);
        if (path === '/notifications') return jsonTextResponse({ notifications: [row], total_rows_notifications: 1 });
        if (path === '/u/alice/user-menu-private-messages')
          return jsonTextResponse({ read_notifications: [], unread_notifications: [row], topics: [], users: [] });
        if (path === '/session/csrf') return jsonTextResponse({ csrf: 'fixture' });
        if (path === '/notifications/mark-read' && req?.method === 'PUT') {
          writes.push(String(req.body));
          throw new Error('lost');
        }
        throw new Error('unexpected ' + path);
      };
      const access = { identityKey: 'linuxdo:7', userId: '7', username: 'alice', fetcher };
      const adapter = notificationAdapters.linuxdo;
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          linuxdo: {
            ...adapter,
            loadDetail: async (item) => ({
              notification: item,
              title: 'pm',
              messages: [{ id: '2', postNumber: 2, contentText: '收到私信', createdAt: null, author: 'Carol' }],
              reply: { format: 'markdown' }
            })
          }
        },
        readAccess: () => access,
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const runtime = {
        ...routeRuntime(gateway),
        activeSources: ['linuxdo' as const],
        identityKeys: { linuxdo: 'linuxdo:7' }
      };
      const open = async (categoryId: string) => {
        const item = (await adapter.listPage({ ...access, categoryId })).items[0]!;
        expect(item.remoteReadId).toEqual('8315');
        return render(linuxDoDetailTree(runtime, item, createNavigationContainerRef<FocusTestStackParamList>()), {
          wrapper: QueryTestWrapper
        });
      };
      const one = await open('all');
      await one.findByLabelText('重试已读状态');
      expect(writes).toEqual(['id=8315']);
      await one.unmount();
      const two = await open(menu);
      await two.findByLabelText('重试已读状态');
      expect(writes).toEqual(['id=8315']);
    }
  );
  it.each([1, 2])('reports only the visible floors above preflight progress %s', async (progress) => {
    const server = privateTimingTransport(false);
    server.setServerProgress(progress);
    const topic = privateTopicReads(server.fetcher);
    await topic.open(1);
    await topic.see(2, 3);
    expect(server.posts).toEqual([
      { topic_id: '201', topic_time: '1000', ...(progress === 1 ? { 'timings[2]': '1000' } : {}), 'timings[3]': '1000' }
    ]);
  });
  it.each([1, 2])('retains private preflight progress %s after a lost write and stale reopen', async (progress) => {
    const server = privateTimingTransport(true);
    server.setServerProgress(progress);
    const topic = privateTopicReads(server.fetcher);
    const view = await topic.open(1);
    await topic.see(3);
    await view.findByLabelText('重试已读状态');
    await view.unmount();
    server.setServerProgress(1);
    const stale = await topic.open(1);
    await topic.see(2);
    await fireEvent.press(await stale.findByLabelText('重试已读状态'));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(100);
    });
    expect(server.posts).toEqual([
      { topic_id: '201', topic_time: '1000', 'timings[3]': '1000' },
      ...(progress === 1 ? [{ topic_id: '201', topic_time: '1050', 'timings[2]': '1050' }] : [])
    ]);
  });

  it.each(
    ['/t/201.json', '/session/csrf', '/topics/timings'].flatMap((stage) =>
      [2, 3].map((progress) => ({ stage, progress }))
    )
  )('reconciles progress $progress from a second detail before dispatch during $stage', async ({ stage, progress }) => {
    const server = privateTimingTransport(false);
    const preflight = Promise.withResolvers<void>();
    let requested = false;
    const topic = privateTopicReads(async (url, init) => {
      if (new URL(url).pathname === stage && !requested) {
        requested = true;
        await preflight.promise;
      }
      return server.fetcher(url, init);
    });
    await topic.open();
    await topic.see(2, 3);
    expect(requested).toBe(true);
    const key = forumWriteReceiptKeys.notificationRead('linuxdo', {
      identityKey: 'linuxdo:7',
      sessionEpoch: 0,
      targetKey: privateTopicReadTarget('201')
    });
    await act(async () => {
      observePrivateProgress(appQueryClient, key, progress);
      preflight.resolve();
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(server.posts).toEqual(progress === 3 ? [] : [{ topic_id: '201', topic_time: '1000', 'timings[3]': '1000' }]);
  });

  function privateTimingTransport(loseFirstResponse: boolean, readback?: number) {
    const posts: Record<string, string>[] = [];
    let lastRead = 1;
    const fetcher: Fetcher = async (input, init) => {
      const path = new URL(input).pathname;
      const request = prepareRequestToSend(init);
      if (path === '/session/csrf') return jsonTextResponse({ csrf: 'fixture' });
      if (path === '/t/201.json')
        return jsonTextResponse({
          id: 201,
          archetype: 'private_message',
          last_read_post_number: lastRead,
          highest_post_number: 3
        });
      if (path === '/topics/timings' && request?.method === 'POST') {
        const fields = Object.fromEntries(new URLSearchParams(String(request.body)));
        posts.push(fields);
        lastRead = readback ?? (fields['timings[3]'] ? 3 : 2);
        if (loseFirstResponse && posts.length === 1) throw new Error('lost response');
        return new Response(null, { status: 204 });
      }
      throw new Error('unexpected private timing request');
    };
    return {
      posts,
      fetcher,
      setServerProgress(floor: number) {
        lastRead = floor;
      }
    };
  }

  it.each([true, false])(
    'reports only new private topic time after the first POST (lost response: %s)',
    async (lost) => {
      const { fetcher, posts } = privateTimingTransport(lost);
      const topic = privateTopicReads(fetcher);
      const view = await topic.open();
      await topic.see(2);
      expect(posts).toEqual([{ topic_id: '201', topic_time: '1000', 'timings[2]': '1000' }]);
      if (lost) expect(view.getByLabelText('重试已读状态')).toBeTruthy();
      await topic.see(3);
      expect(posts).toEqual([
        { topic_id: '201', topic_time: '1000', 'timings[2]': '1000' },
        { topic_id: '201', topic_time: '1050', 'timings[3]': '1000' }
      ]);
      expect(view.queryByLabelText('重试已读状态')).toBeNull();
    }
  );

  it.each(['preflight', 'readback'] as const)(
    'retains the higher floor confirmed on %s when a private topic reopens with stale data',
    async (source) => {
      const server = privateTimingTransport(false, 3);
      if (source === 'preflight') server.setServerProgress(3);
      const topic = privateTopicReads(server.fetcher);
      const first = await topic.open(1);
      await topic.see(2);
      const expected = source === 'preflight' ? [] : [{ topic_id: '201', topic_time: '1000', 'timings[2]': '1000' }];
      expect(server.posts).toEqual(expected);
      await first.unmount();
      server.setServerProgress(1);
      const stale = await topic.open(1);
      await topic.see(3);
      expect(server.posts).toEqual(expected);
      expect(topic.markRead).toHaveBeenCalledTimes(1);
      await stale.unmount();
      await topic.open(1, true, 1);
      await topic.see(3);
      expect(server.posts).toEqual([...expected, { topic_id: '201', topic_time: '1000', 'timings[3]': '1000' }]);
    }
  );

  it('settles a lost higher private read when a lower manual retry finds the server already caught up', async () => {
    const { fetcher, posts } = privateTimingTransport(true);
    const topic = privateTopicReads(fetcher);
    const first = await topic.open(1);
    await topic.see(3);
    await first.findByLabelText('重试已读状态');
    await first.unmount();
    const stale = await topic.open(1);
    await topic.see(2);
    expect(topic.writes()).toEqual([['3']]);
    await fireEvent.press(await stale.findByLabelText('重试已读状态'));
    await waitFor(() => expect(topic.writes()).toEqual([['3'], ['2']]));
    expect(posts).toEqual([{ topic_id: '201', topic_time: '1000', 'timings[3]': '1000' }]);
    await waitFor(() => expect(mockDetailNavigationProps.onRetryMark).toBeUndefined());
    expect(stale.queryByLabelText('重试已读状态')).toBeNull();
  });

  it.each([undefined, '8315'])('remembers private progress from either detail entry (notification %s)', async (id) => {
    const server = privateTimingTransport(false);
    const topic = privateTopicReads(server.fetcher);
    const first = await topic.open(3, false, 0, id);
    await first.unmount();
    await topic.open(1);
    await topic.see(3);
    expect(server.posts).toEqual([]);
  });

  it('keeps initial private progress despite older detail and preflight snapshots within the same session', async () => {
    const { fetcher, posts } = privateTimingTransport(false);
    const topic = privateTopicReads(fetcher);
    const first = await topic.open(3, false);
    await topic.see(2, 3);
    expect(posts).toEqual([]);
    await first.unmount();
    const stale = await topic.open(1);
    await topic.see(2);
    expect(posts).toEqual([]);
    expect(topic.markRead).not.toHaveBeenCalled();
    await stale.unmount();
    await topic.open(1, true, 1);
    await topic.see(2);
    expect(posts).toEqual([{ topic_id: '201', topic_time: '1000', 'timings[2]': '1000' }]);
  });

  it('records stationary visible floors once and continues after a partial private read', async () => {
    const topic = privateTopicReads();
    topic.markRead.mockResolvedValueOnce({ confirmed: true, remainingUnread: true });
    const view = await topic.open();
    try {
      await topic.see(2);
      await topic.see(3);
      expect(topic.writes()).toEqual([['2'], ['3']]);
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it.each([3, 2, 1])('reconciles a lost private read on reopening with the server at floor %s', async (lastRead) => {
    const topic = privateTopicReads();
    topic.markRead.mockResolvedValueOnce({ confirmed: false });
    const first = await topic.open();
    await topic.see(2);
    expect(await first.findByLabelText('重试已读状态')).toBeTruthy();
    await first.unmount();
    const reopened = await topic.open(lastRead, lastRead < 3);
    await topic.see(lastRead === 1 ? 2 : 3);
    if (lastRead === 1) {
      expect(topic.writes()).toEqual([['2']]);
      await fireEvent.press(reopened.getByLabelText('重试已读状态'));
      expect(mockDetailNavigationProps.markMessage).not.toBe('请先阅读需要标记的私信');
      await waitFor(() => expect(topic.writes()).toEqual([['2'], ['2']]));
    } else {
      expect(topic.writes()).toEqual(lastRead === 2 ? [['2'], ['3']] : [['2']]);
    }
    expect(reopened.queryByLabelText('重试已读状态')).toBeNull();
    expect(mockDetailNavigationProps.onRetryMark).toBeUndefined();
    await reopened.unmount();
  });

  it('does not replay a private read that the retry refresh already confirmed', async () => {
    const topic = privateTopicReads();
    topic.markRead.mockResolvedValueOnce({ confirmed: false });
    const view = await topic.open();
    await topic.see(2);
    topic.setLastRead(2);
    await fireEvent.press(await view.findByLabelText('重试已读状态'));
    await waitFor(() => expect(view.queryByLabelText('重试已读状态')).toBeNull());
    expect(topic.writes()).toEqual([['2']]);
    await topic.see(3);
    expect(topic.writes()).toEqual([['2'], ['3']]);
  });

  it.each(['list', 'topic', 'actor'] as const)(
    'ignores captured %s navigation after leaving the notification route and permits returning',
    async (source) => {
      const item = { ...notification, id: 'first', unread: false, actor: { id: '9', name: 'actor' } };
      const topic: Topic = createTestTopic('nodeseek', '42', {
        title: 'Linked topic',
        author: 'actor',
        createdAt: '2026-10-24T00:00:00Z'
      });
      const gateway = notificationGateway({
        getCategories: jest.fn(async () => []),
        listAllPage: jest.fn(async () => ({
          qualities: {},
          items: [item],
          errors: {},
          nextCursors: {},
          hasMore: false
        })),
        loadDetail: jest.fn(async () => ({ notification: item, title: 'Loaded detail', contentText: 'body', topic })),
        markRead: jest.fn(async () => ({ confirmed: true }))
      });
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      await render(
        <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator initialRouteName={source === 'list' ? 'notifications' : 'NotificationDetail'}>
              <FocusTestStack.Screen name="notifications">
                {(props) => <NotificationsRoute navigation={props.navigation as never} route={props.route} />}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen
                name="NotificationDetail"
                initialParams={{ notification: item, identityKey: 'nodeseek:new-account' }}
              >
                {(props) =>
                  source === 'list' ? null : (
                    <NotificationDetailRoute navigation={props.navigation as never} route={props.route} />
                  )
                }
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Topic">{() => null}</FocusTestStack.Screen>
              <FocusTestStack.Screen name="User">{() => null}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      await waitFor(() =>
        expect(source === 'list' ? mockListNavigationProps.items : mockDetailNavigationProps.detail).toBeTruthy()
      );
      const list = mockListNavigationProps;
      const detail = mockDetailNavigationProps;
      const open = (id: string) =>
        source === 'list'
          ? list.onItemPress({ ...item, id })
          : source === 'topic'
            ? detail.onOpenTopic({ ...topic, id })
            : detail.onOpenActor?.({
                source: 'nodeseek',
                id,
                username: `actor${id}`,
                url: `https://www.nodeseek.com/space/${id}`
              });
      await act(() => {
        open('42');
        open('43');
        open('44');
      });
      expect(navigation.getRootState()?.routes).toHaveLength(2);
      expect(navigation.getCurrentRoute()?.params).toEqual(
        expect.objectContaining(
          source === 'list'
            ? { notification: expect.objectContaining({ id: '42' }) }
            : source === 'topic'
              ? { topic: expect.objectContaining({ id: '42' }) }
              : { user: expect.objectContaining({ id: '42' }) }
        )
      );
      await act(() => navigation.goBack());
      await act(() => open('43'));
      expect(navigation.getRootState()?.routes).toHaveLength(2);
    }
  );
  it.each(['current', 'blur', 'background'] as const)(
    'handles a pending detail account check after %s without opening an obsolete login intent',
    async (change) => {
      const item: ForumNotification = {
        ...notification,
        source: 'linuxdo',
        id: 'pm:201',
        unread: false,
        target: { type: 'private-conversation', conversationId: '201' }
      };
      const fetcher = jest.fn(async () => new Response('{"errors":["页面不存在"]}', { status: 404 }));
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const accountCheck = Promise.withResolvers<AccountReconcileResult>();
      let runtime: NotificationRouteRuntimeValue = {
        ...routeRuntime(gateway),
        activeSources: ['linuxdo'],
        identityKeys: { linuxdo: 'linuxdo:7' },
        identitySignature: 'linuxdo:7',
        reconcileAccountStatus: jest.fn(() => accountCheck.promise)
      };
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const tree = () => (
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator initialRouteName="NotificationDetail">
              <FocusTestStack.Screen
                name="NotificationDetail"
                initialParams={{ notification: item, identityKey: 'linuxdo:7' }}
              >
                {(props) => <NotificationDetailRoute navigation={props.navigation as never} route={props.route} />}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
      const view = await render(tree(), { wrapper: QueryTestWrapper });
      try {
        await waitFor(() => expect(view.getByText('重试')).toBeTruthy());
        await pressTexts(view, '重试', '重试');
        expect(runtime.reconcileAccountStatus).toHaveBeenCalledTimes(1);
        if (change === 'blur') await act(async () => navigation.navigate('Other'));
        if (change === 'background') await act(async () => focusManager.setFocused(false));
        runtime = {
          ...runtime,
          activeSources: [],
          identityKeys: {},
          sessionEpochs: { ...runtime.sessionEpochs, linuxdo: 1 }
        };
        // Commit the anonymous epoch before the pending controller returns its result.
        await view.rerender(tree());
        await actResolveAndWait(accountCheck, () => accountCheck.promise, {
          status: 'anonymous',
          session: createSiteSessionStates().linuxdo
        });
        if (change === 'current') {
          await waitFor(() => expect(runtime.openAccountSurface).toHaveBeenCalledTimes(1));
        } else {
          expect(runtime.openAccountSurface).not.toHaveBeenCalled();
          if (change === 'blur') await act(async () => navigation.goBack());
          else await act(async () => focusManager.setFocused(true));
          await waitFor(() => expect(view.getByText('去登录')).toBeTruthy());
          await fireEvent.press(view.getByText('去登录'));
          await waitFor(() => expect(runtime.openAccountSurface).toHaveBeenCalledTimes(1));
        }
        expect(fetcher).toHaveBeenCalledTimes(1);
      } finally {
        accountCheck.resolve({ status: 'stale' });
        await act(async () => focusManager.setFocused(true));
        await view.unmount();
      }
    }
  );

  it.each(['epoch', 'identity', 'disabled'] as const)(
    'resumes the exact detail after verification and isolates a stale %s recovery',
    async (change) => {
      const events = captureDiagnosticEvents();
      appQueryClient.clear();
      const item: ForumNotification = {
        ...notification,
        source: 'linuxdo',
        id: 'pm:201',
        unread: false,
        target: { type: 'private-conversation', conversationId: '201' }
      };
      let challenged = true;
      const response = Promise.withResolvers<Response>();
      const fetcher = jest.fn(async () =>
        challenged
          ? new Response('<title>Just a moment...</title>', { status: 403, headers: { 'content-type': 'text/html' } })
          : response.promise
      );
      let sessionEpoch = 0;
      const gateway = createNotificationGateway({
        readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher }),
        requestSessionEpoch: () => sessionEpoch,
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      let recovery: ReadRecovery | undefined;
      let runtime = {
        ...routeRuntime(gateway),
        activeSources: ['linuxdo'],
        identityKeys: { linuxdo: 'linuxdo:7' },
        identitySignature: 'linuxdo:7',
        openAccountSurface: jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(
          async (_source, _message, next) => {
            recovery = next && 'queryKey' in next ? next : undefined;
          }
        )
      } satisfies NotificationRouteRuntimeValue;
      const tree = () =>
        notificationDetailTree(runtime, {
          notification: item,
          identityKey: 'linuxdo:7',
          key: 'detail',
          navigation: { navigate: jest.fn(), setOptions: jest.fn() }
        });
      const view = await render(tree(), { wrapper: QueryTestWrapper });
      try {
        await waitFor(() => expect(view.getByText('去验证')).toBeTruthy());
        const initialReads = fetcher.mock.calls.length;
        await fireEvent.press(view.getByText('去验证'));
        expect(fetcher).toHaveBeenCalledTimes(initialReads);
        expect(recovery?.queryKey).toEqual(
          forumQueryKeys.notificationDetail({
            source: 'linuxdo',
            identityKey: 'linuxdo:7',
            notificationId: item.id,
            sessionEpoch: 0
          })
        );
        challenged = false;
        const retries = [recovery!.resume(), recovery!.resume()];
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(initialReads + 1));
        await act(async () => {
          response.resolve(
            jsonTextResponse({
              id: 201,
              title: '私信',
              slug: 'private-topic',
              archetype: 'private_message',
              posts_count: 1,
              created_at: '2026-10-01T00:00:00Z',
              post_stream: {
                stream: [1],
                posts: [{ id: 1, post_number: 1, username: 'bob', cooked: '<p>验证后正文</p>' }]
              }
            })
          );
          expect(await Promise.all(retries)).toEqual(['completed', 'completed']);
        });
        await waitFor(() => expect(view.getByText('验证后正文')).toBeTruthy());
        const completedReads = fetcher.mock.calls.length;
        if (change === 'epoch') sessionEpoch++;
        runtime =
          change === 'identity'
            ? { ...runtime, identityKeys: { linuxdo: 'linuxdo:8' } }
            : change === 'disabled'
              ? { ...runtime, enabledNotificationSources: [] }
              : { ...runtime, sessionEpochs: { ...runtime.sessionEpochs, linuxdo: 1 } };
        await view.rerender(tree());
        const currentReads = completedReads + (change === 'epoch' ? 1 : 0);
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(currentReads));
        expect(await recovery!.resume()).toBe('stale');
        expect(fetcher).toHaveBeenCalledTimes(currentReads);
        const retry = events.find(
          (event) => event.operation === 'notification-detail-retry' && event.phase === 'intent'
        );
        expect(retry).toBeDefined();
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              traceId: retry?.traceId,
              phase: 'finish',
              outcome: 'blocked',
              reason: 'verification_required',
              state: 'open'
            }),
            expect.objectContaining({
              operation: 'notification-detail-resume',
              phase: 'finish',
              outcome: 'success'
            }),
            expect.objectContaining({
              operation: 'notification-detail-resume',
              phase: 'finish',
              outcome: 'stale',
              reason: 'stale'
            })
          ])
        );
        const resume = events.find(
          (event) => event.operation === 'notification-detail-resume' && event.phase === 'intent'
        );
        expect(resume).toMatchObject({ parentTraceId: retry?.traceId });
        expect(events).toContainEqual(
          expect.objectContaining({ operation: 'notification-detail', phase: 'intent', parentTraceId: resume?.traceId })
        );
        expect(JSON.stringify(events)).not.toMatch(/pm:201|linuxdo:7|private-topic|验证后正文/);
        if (change !== 'epoch') {
          runtime = {
            ...runtime,
            enabledNotificationSources: notificationSources,
            identityKeys: { linuxdo: 'linuxdo:7' }
          };
          await view.rerender(tree());
          const readsAfterReturn = fetcher.mock.calls.length;
          expect(await recovery!.resume()).toBe('stale');
          expect(fetcher).toHaveBeenCalledTimes(readsAfterReturn);
        }
      } finally {
        response.resolve(new Response('{}'));
        await view.unmount();
      }
    }
  );

  it.each(['list', 'detail'] as const)(
    'aborts the NodeSeek notification %s recovery when its verification attempt closes',
    async (flow) => {
      const item = { ...notification, unread: false, title: 'NodeSeek 验证后消息' };
      const release = Promise.withResolvers<void>();
      let recovery: ReadRecovery | undefined;
      let challenged = true;
      let requestSignal: AbortSignal | undefined;
      const read = async (options: NotificationAdapterAccess) => {
        if (challenged) throw Object.assign(new Error('站点需要验证'), { source: 'nodeseek', reason: 'cloudflare' });
        requestSignal = options.signal;
        await release.promise;
      };
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          nodeseek: {
            ...notificationAdapters.nodeseek,
            listPage: async (options) => {
              await read(options);
              return completeNotificationPage([item]);
            },
            loadDetail: async (_item, options) => {
              await read(options);
              return { notification: item, title: item.title };
            }
          }
        },
        readAccess: () => ({ identityKey: 'nodeseek:7', userId: '7' }),
        privateAccessAllowed: () => true,
        sourceAllowed: () => true
      });
      const runtime = {
        ...routeRuntime(gateway),
        identityKeys: { nodeseek: 'nodeseek:7' },
        identitySignature: 'nodeseek:7',
        openAccountSurface: jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(
          async (_source, _message, next) => {
            recovery = next && 'queryKey' in next ? next : undefined;
          }
        )
      } satisfies NotificationRouteRuntimeValue;
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            {flow === 'list' ? (
              <NotificationsRoute
                navigation={{ navigate: jest.fn(), setParams: jest.fn() } as never}
                route={{ key: 'notifications', name: 'notifications', params: { source: 'nodeseek' } }}
              />
            ) : (
              <NotificationDetailRoute
                navigation={{ navigate: jest.fn(), setOptions: jest.fn() } as never}
                route={{
                  key: 'detail',
                  name: 'NotificationDetail',
                  params: { notification: item, identityKey: 'nodeseek:7' }
                }}
              />
            )}
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        const verification = await waitFor(() =>
          flow === 'list' ? view.getByRole('button', { name: '去验证 NodeSeek' }) : view.getByText('去验证')
        );
        await fireEvent.press(verification);
        expect(recovery).toBeDefined();
        const controller = new AbortController();
        challenged = false;
        const { pending: running } = await actStart(() => recovery!.resume(controller.signal));
        await waitFor(() => expect(requestSignal).toBeDefined());
        await act(async () => {
          controller.abort();
          release.resolve();
          await expect(running).resolves.toBe('stale');
        });
        expect(requestSignal?.aborted).toBe(true);
        expect(view.queryByText(item.title)).toBeNull();
        expect(runtime.clearReadBlock).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await view.unmount();
      }
    }
  );

  it('shows a disabled-source guide without mounting a notification detail controller', async () => {
    const setOptions = jest.fn();
    const gateway = notificationGateway();
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['nodeseek'],
      enabledNotificationSources: ['linuxdo']
    } as NotificationRouteRuntimeValue;

    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NotificationDetailRoute
          navigation={{ navigate: jest.fn(), setParams: jest.fn(), setOptions } as never}
          route={{
            key: 'notification-detail',
            name: 'NotificationDetail',
            params: { notification, identityKey: 'nodeseek:new-account' }
          }}
        />
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    expect(view.getByText('NodeSeek已停用')).toBeTruthy();
    expect(setOptions).toHaveBeenLastCalledWith({ title: '消息详情', headerTitle: undefined });
    expectTexts(view, '该内容源已停用，启用后才能查看此内容。', '管理内容源');
    expect(
      appQueryClient.getQueryState(
        forumQueryKeys.notificationDetail({
          source: notification.source,
          identityKey: 'nodeseek:new-account',
          notificationId: notification.id,
          sessionEpoch: 0
        })
      )
    ).toBeUndefined();
    expectNoCalls({ loadDetail: gateway.loadDetail, markRead: gateway.markRead });
  });

  it('never loads or marks an old notification through a newly confirmed account', async () => {
    const loadDetail = jest.fn(async () => ({ notification, title: '消息详情', contentText: '正文' }));
    const markRead = jest.fn(async () => ({ confirmed: true }));
    const gateway = notificationGateway({ loadDetail, markRead });
    const runtime = routeRuntime(gateway);
    const navigation = detailNavigation();

    const view = await render(
      notificationDetailTree(runtime, { notification, identityKey: 'nodeseek:old-account', navigation }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByText(/账号状态已变化/)).toBeTruthy());
    expectNoCalls({ loadDetail, markRead });
    expect(view.queryByText('重试')).toBeNull();
  });

  it('opens the notification topic and exact reply after detail loading fails on a native press', async () => {
    const item: ForumNotification = {
      ...notification,
      target: {
        type: 'topic-post',
        topicId: '201',
        postId: '987',
        postNumber: 12,
        url: 'https://www.nodeseek.com/post-201-1'
      }
    };
    const gateway = notificationGateway({
      loadDetail: jest.fn(async () => {
        throw new Error('帖子内容未找到');
      })
    });
    const navigation = detailNavigation();
    const view = await render(
      notificationDetailTree(routeRuntime(gateway), {
        notification: item,
        identityKey: 'nodeseek:new-account',
        navigation
      }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByText('帖子内容未找到')).toBeTruthy());
    await fireEvent.press(view.getByText('前往主题回复'), { nativeEvent: { pageX: 120, pageY: 300 } });

    expect(navigation.navigate).toHaveBeenCalledWith('Topic', {
      topic: expect.objectContaining({ source: 'nodeseek', id: '201', title: item.title }),
      location: { kind: 'reply', target: { commentId: 987, floor: 12 } }
    });
    expect(gateway.markRead).not.toHaveBeenCalled();
  });

  async function renderLinuxDoNotification(item: ForumNotification, gateway: Parameters<typeof routeRuntime>[0]) {
    const runtime: NotificationRouteRuntimeValue = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:alice' },
      identitySignature: 'linuxdo:alice'
    };
    const navigation = detailNavigation();
    const view = await render(
      notificationDetailTree(runtime, { notification: item, identityKey: 'linuxdo:alice', navigation }),
      { wrapper: QueryTestWrapper }
    );
    return { view, navigation };
  }

  it('opens a topic-only notification without inventing a reply target', async () => {
    const item: ForumNotification = {
      source: 'linuxdo',
      id: 'topic-reminder:18',
      kind: 'system',
      actor: { name: '站内消息' },
      title: '主题提醒',
      preview: '这是主题级通知，不对应某一条回复。',
      createdAt: '2026-08-07T03:00:00.000Z',
      unread: false,
      target: {
        type: 'topic',
        topicId: '201',
        url: 'https://linux.do/t/topic-reminder/201'
      }
    };
    const gateway = notificationGateway({
      loadDetail: jest.fn(async () =>
        notificationAdapters.linuxdo.loadDetail(item, { identityKey: 'linuxdo:alice', userId: 'alice' })
      ),
      markRead: jest.fn(async () => ({ confirmed: true }))
    });
    const { view, navigation } = await renderLinuxDoNotification(item, gateway);

    await waitFor(() => expect(view.getByText(item.preview!)).toBeTruthy());
    await fireEvent.press(view.getByText('查看相关主题'));

    expect(navigation.navigate).toHaveBeenCalledWith('Topic', {
      topic: expect.objectContaining({ source: 'linuxdo', id: '201', isSummaryPlaceholder: true }),
      location: undefined
    });
  });

  it('opens a linux.do private mention as an unverified topic summary at the notification reply', async () => {
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      kind: 'mention',
      unread: false,
      target: { type: 'topic-post', topicId: '201', postId: '777', postNumber: 12, url: 'https://linux.do/t/201/12' }
    };
    const gateway = createNotificationGateway({
      adapters: notificationAdapters,
      privateAccessAllowed: () => true,
      sourceAllowed: (source) => source === 'linuxdo',
      readAccess: () => ({
        identityKey: 'linuxdo:alice',
        userId: 'alice',
        fetcher: async (url) => {
          expect(url).toBe('https://linux.do/posts/777.json');
          return Response.json({ cooked: '<p>私信提及正文</p>' });
        }
      })
    });
    const { view, navigation } = await renderLinuxDoNotification(item, gateway);

    await view.findByText('私信提及正文');
    await fireEvent.press(view.getByText('前往主题回复'));
    expect(navigation.navigate).toHaveBeenCalledWith('Topic', {
      topic: expect.objectContaining({ source: 'linuxdo', id: '201', isSummaryPlaceholder: true }),
      location: { kind: 'reply', target: { commentId: 777, floor: 12 } }
    });
  });

  it.each(['777', undefined])(
    'preserves a notification opening identity until it can be confirmed: %s',
    async (postId) => {
      const item: ForumNotification = {
        source: 'linuxdo',
        id: 'watching-first-post:54',
        kind: 'system',
        actor: { name: 'everythink98' },
        title: 'LINUX DO 社区抽奖规则',
        createdAt: '2026-08-06T23:50:00.000Z',
        unread: false,
        target: {
          type: 'topic-post',
          topicId: '201',
          postId,
          postNumber: 1,
          url: 'https://linux.do/t/lottery-rules/201/1'
        }
      };
      const topic = createTestTopic('linuxdo', '201', {
        title: item.title,
        author: item.actor.name,
        url: item.target.type === 'topic-post' ? item.target.url : '',
        createdAt: item.createdAt || ''
      });
      const gateway = notificationGateway({
        loadDetail: jest.fn(async () => ({
          notification: item,
          title: item.title,
          contentText: '抽奖规则正文',
          topic
        })),
        markRead: jest.fn(async () => ({ confirmed: true }))
      });
      const { view, navigation } = await renderLinuxDoNotification(item, gateway);

      await waitFor(() => expect(view.getByText('抽奖规则正文')).toBeTruthy());
      await fireEvent.press(view.getByText('查看相关主题'));

      expect(navigation.navigate).toHaveBeenCalledWith('Topic', {
        topic: expect.objectContaining({ source: 'linuxdo', id: '201' }),
        location: postId ? { kind: 'reply', target: { commentId: 777, floor: 1 } } : { kind: 'opening' }
      });
    }
  );

  it('shows the Yaohuo system window and appends later replies in the same read-only timeline', async () => {
    const item: ForumNotification = {
      source: 'yaohuo',
      id: '41',
      kind: 'system',
      actor: { name: '系统' },
      title: '回复通知',
      createdAt: null,
      unread: false,
      target: { type: 'message-detail', messageId: '41', url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?id=41' }
    };
    const gateway = notificationGateway({
      loadDetail: jest.fn(async () =>
        notificationAdapters.yaohuo.loadDetail(item, {
          identityKey: 'yaohuo:7',
          userId: '7',
          fetcher: async () =>
            new Response(`<div class="msgview-page" data-message-id="41" data-partner-id="0">
              <div class="chat-list">
                <div class="chat-msg chat-msg--notice" data-message-id="40"><div class="chat-bubble">相邻的回复</div></div>
                <div class="chat-msg chat-msg--notice is-anchor" data-message-id="41"><div class="chat-bubble">点中的回复</div></div>
              </div>
              <div id="msgviewNewer"><button>加载更新</button></div>
            </div>`)
        })
      ),
      loadLaterMessages: jest.fn(async () => ({
        messages: [{ id: 'chat:42', author: '系统', contentText: '后来的回复', createdAt: null, mine: false }],
        newerCursor: null
      })),
      markRead: jest.fn(async () => ({ confirmed: true }))
    });
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['yaohuo'],
      identityKeys: { yaohuo: 'yaohuo:7' },
      identitySignature: 'yaohuo:7'
    } satisfies NotificationRouteRuntimeValue;
    const navigation = detailNavigation();
    const view = await render(
      notificationDetailTree(runtime, { notification: item, identityKey: 'yaohuo:7', key: 'detail', navigation }),
      { wrapper: QueryTestWrapper }
    );

    expect(await view.findByText('相邻的回复')).toBeTruthy();
    expect(view.getByText('点中的回复')).toBeTruthy();
    expect(view.queryByLabelText('回复私信')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '加载更新消息' }));
    expect(await view.findByText('后来的回复')).toBeTruthy();
    expect(gateway.loadLaterMessages).toHaveBeenCalledWith(item, '41:0:41', 'yaohuo:7', expect.any(AbortSignal), 0);
    expect(view.getAllByText(/(?:相邻的|点中的|后来的)回复/)).toHaveLength(3);
    expect(view.queryByRole('button', { name: '加载更新消息' })).toBeNull();
    jest.mocked(gateway.loadLaterMessages).mockResolvedValueOnce({
      messages: [
        { id: 'chat:42', author: '系统', contentText: '后来的回复', createdAt: null, mine: false },
        { id: 'chat:43', author: '系统', contentText: '刷新后的消息', createdAt: null, mine: false }
      ],
      newerCursor: null
    });
    await actAndWait(() =>
      appQueryClient.invalidateQueries({ queryKey: [...forumQueryKeys.notifications('yaohuo'), 'detail'] })
    );
    expect(await view.findByText('刷新后的消息')).toBeTruthy();
    expect(view.getAllByText('后来的回复')).toHaveLength(1);
    expect(view.getByText('点中的回复')).toBeTruthy();
    expect(gateway.loadLaterMessages).toHaveBeenCalledTimes(2);
  });

  it('opens the topic and exact reply from the Yaohuo notice action row', async () => {
    const item: ForumNotification = {
      source: 'yaohuo',
      id: 'message:41',
      kind: 'private-message',
      actor: { name: 'Clover' },
      title: '妖火私信',
      createdAt: '2026-07-03T05:45:52.000Z',
      unread: false,
      target: {
        type: 'message-detail',
        messageId: '41',
        url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?id=41'
      }
    };
    const gateway = notificationGateway({
      loadDetail: jest.fn(async () =>
        notificationAdapters.yaohuo.loadDetail(item, {
          identityKey: 'yaohuo:7',
          userId: '7',
          fetcher: async () =>
            new Response(`<div class="msgview-page" data-message-id="41" data-partner-id="9">
              <div class="chat-list"><div class="chat-msg chat-msg--in is-anchor" data-message-id="41">
                <div class="chat-bubble">
                  <div class="notice-card">
                    <p>有人回复了你的帖子。</p>
                    <div class="notice-card-actions">
                      <a href="/bbs-1560939.html">查看帖子</a>
                      <a href="/bbs/book_re.aspx?classid=177&amp;id=1560939&amp;tofloor=90&amp;fromuserid=1000">查看回复</a>
                    </div>
                  </div>
                  <p><a href="/bbs-1560940.html">查看帖子</a></p>
                </div>
              </div></div></div>`)
        })
      ),
      markRead: jest.fn(async () => ({ confirmed: true }))
    });
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['yaohuo'] as const,
      identityKeys: { yaohuo: 'yaohuo:7' },
      identitySignature: 'yaohuo:7'
    } as NotificationRouteRuntimeValue;
    const navigation = detailNavigation();
    const view = await render(
      notificationDetailTree(runtime, { notification: item, identityKey: 'yaohuo:7', navigation }),
      { wrapper: QueryTestWrapper }
    );

    const actions = within(await view.findByTestId('notification-notice-actions'));
    expect(view.getByText('有人回复了你的帖子。')).toBeTruthy();
    expect(view.getAllByRole('link', { name: '查看帖子' })).toHaveLength(2);
    await fireEvent.press(actions.getByRole('link', { name: '查看帖子' }));
    await fireEvent.press(actions.getByRole('link', { name: '查看回复' }));

    expect(navigation.navigate).toHaveBeenNthCalledWith(1, 'Topic', {
      topic: expect.objectContaining({ source: 'yaohuo', id: '1560939' }),
      location: undefined
    });
    expect(navigation.navigate).toHaveBeenNthCalledWith(2, 'Topic', {
      topic: expect.objectContaining({ source: 'yaohuo', id: '1560939', categoryId: '177' }),
      location: { kind: 'reply', target: { floor: 90 } }
    });
  });

  it('reports an external notification link that Android cannot open', async () => {
    const item: ForumNotification = {
      ...notification,
      id: 'information:external-link',
      kind: 'system',
      unread: false
    };
    const gateway = notificationGateway({
      loadDetail: jest.fn(async () => ({
        notification: item,
        title: '系统消息',
        contentHtml: '<a href="https://example.com/help">查看帮助</a> <a href="mailto:support@example.com">邮件支持</a>'
      }))
    });
    const runtime = routeRuntime(gateway);
    const navigation = detailNavigation();
    const rejection = Promise.reject(new Error('browser unavailable'));
    void rejection.catch(() => undefined);
    const openBrowserAsync = jest.spyOn(WebBrowser, 'openBrowserAsync').mockReturnValue(rejection);
    try {
      const view = await render(
        notificationDetailTree(runtime, { notification: item, identityKey: 'nodeseek:new-account', navigation }),
        { wrapper: QueryTestWrapper }
      );

      await waitFor(() => expect(view.getByRole('link', { name: '查看帮助' })).toBeTruthy());
      await fireEvent.press(view.getByRole('link', { name: '查看帮助' }));
      await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('browser unavailable'));

      expectCalledOnce({ openBrowserAsync, notify: runtime.notify, loadDetail: gateway.loadDetail });
      expect(navigation.navigate).not.toHaveBeenCalled();

      await fireEvent.press(view.getByRole('link', { name: '邮件支持' }));

      expect(openBrowserAsync).toHaveBeenCalledTimes(1);
      expect(runtime.notify).toHaveBeenNthCalledWith(2, '仅支持打开 http/https 链接。');
      expect(runtime.notify).toHaveBeenCalledTimes(2);
      expect(gateway.loadDetail).toHaveBeenCalledTimes(1);
      expect(navigation.navigate).not.toHaveBeenCalled();
    } finally {
      openBrowserAsync.mockRestore();
    }
  });

  it('opens original and bubble links only while their private-message route is focused', async () => {
    const item: ForumNotification = {
      ...notification,
      id: 'message:external-links',
      kind: 'private-message',
      unread: false,
      target: { type: 'private-conversation', conversationId: '9' }
    };
    const gateway = notificationGateway({
      loadDetail: jest.fn(async () => ({
        notification: item,
        title: '私信详情',
        contentHtml: '<a href="https://example.com/original">原消息外链</a>',
        messages: [
          {
            id: 'message-1',
            createdAt: null,
            author: 'Bob',
            contentHtml: '<a href="https://example.com/bubble">气泡外链</a>',
            mine: false
          }
        ],
        reply: { format: 'markdown' as const }
      }))
    });
    const runtime = routeRuntime(gateway);
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const subscription = Linking.addEventListener('url', () => {});
    const addEventListener = jest.fn<typeof Linking.addEventListener>(() => subscription);
    const linking = { addEventListener, getInitialURL: async () => null };
    function pushTopic(destination: { topic: Topic }) {
      if (!navigation.isReady()) return false;
      navigation.dispatch(StackActions.push('Topic', destination));
      return true;
    }
    function Navigator() {
      const onReady = useAppDeepLinkNavigation(linking, pushTopic);
      return (
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigation} onReady={onReady}>
            <FocusTestStack.Navigator initialRouteName="NotificationDetail">
              <FocusTestStack.Screen
                name="NotificationDetail"
                initialParams={{ notification: item, identityKey: 'nodeseek:new-account' }}
              >
                {(props) => <NotificationDetailRoute navigation={props.navigation as never} route={props.route} />}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Topic">{() => <Text>新打开的主题</Text>}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
    }
    const openBrowserAsync = jest
      .spyOn(WebBrowser, 'openBrowserAsync')
      .mockResolvedValue({ type: WebBrowser.WebBrowserResultType.OPENED });
    const view = await render(<Navigator />, { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(view.getByRole('link', { name: '原消息外链' })).toBeTruthy());
      await fireEvent.press(view.getByRole('link', { name: '原消息外链' }));
      await fireEvent.press(view.getByRole('link', { name: '气泡外链' }));
      expect(openBrowserAsync).toHaveBeenNthCalledWith(1, 'https://example.com/original');
      expect(openBrowserAsync).toHaveBeenNthCalledWith(2, 'https://example.com/bubble');

      openBrowserAsync.mockClear();
      const [[, onUrl]] = addEventListener.mock.calls;
      await act(async () => {
        onUrl({ url: 'https://linux.do/t/176543' });
        expect(navigation.getCurrentRoute()?.name).toBe('Topic');
        await fireEvent.press(view.getByRole('link', { name: '原消息外链', includeHiddenElements: true }));
        await fireEvent.press(view.getByRole('link', { name: '气泡外链', includeHiddenElements: true }));
      });
      expect(openBrowserAsync).not.toHaveBeenCalled();

      await act(() => navigation.goBack());
      await fireEvent.press(await view.findByRole('link', { name: '原消息外链' }));
      await fireEvent.press(view.getByRole('link', { name: '气泡外链' }));
      expect(openBrowserAsync.mock.calls).toEqual([['https://example.com/original'], ['https://example.com/bubble']]);
      expect(runtime.notify).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      openBrowserAsync.mockRestore();
      appQueryClient.clear();
    }
  });

  it('shows an explicit continuation for a long NodeSeek notification and consumes no pages on automatic refetch', async () => {
    const item: ForumNotification = {
      ...notification,
      id: 'reply:long-lookup',
      unread: false,
      target: { type: 'topic-post', topicId: '52', postId: '501', url: 'https://www.nodeseek.com/post-52-1' }
    };
    const identityKey = 'nodeseek:new-account';
    const pending = new NodeSeekNotificationSearchIncomplete(
      { topicId: '52', commentId: 501, nextPage: 8, lastPage: 12, seedPage: 1 },
      createTestTopic('nodeseek', '52', { title: 'Topic', author: 'op' }),
      item.id,
      identityKey
    );
    const loadDetail = jest.fn<NotificationGateway['loadDetail']>(async (_item, _identity, _signal, _trace, scan) => {
      if (scan !== pending) throw pending;
      return { notification: item, title: 'Topic', contentText: '找到指定评论' };
    });
    const runtime = routeRuntime(notificationGateway({ loadDetail }));
    const navigation = detailNavigation();
    const view = await render(
      notificationDetailTree(runtime, { notification: item, identityKey, key: 'stable-comment', navigation }),
      { wrapper: QueryTestWrapper }
    );
    const more = await waitFor(() => view.getByRole('button', { name: '继续查找' }));
    const queryKey = forumQueryKeys.notificationDetail({
      source: 'nodeseek',
      identityKey,
      notificationId: item.id,
      sessionEpoch: 0
    });
    await actAndWait(() => appQueryClient.refetchQueries({ queryKey, exact: true }));
    expect(loadDetail).toHaveBeenCalledTimes(1);
    await fireEvent.press(more);
    await waitFor(() => expect(view.getByText('找到指定评论')).toBeTruthy());
    expect(loadDetail).toHaveBeenCalledTimes(2);
    expect(runtime.reconcileAccountStatus).not.toHaveBeenCalled();
  });

  it('drops the pending NodeSeek scan when the notification detail changes', async () => {
    const identityKey = 'nodeseek:new-account';
    const item: ForumNotification = {
      ...notification,
      id: 'long-lookup:first',
      unread: false,
      target: { type: 'topic-post', topicId: '52', postId: '501', url: 'https://www.nodeseek.com/post-52-1' }
    };
    const other = { ...notification, id: 'long-lookup:second', unread: false };
    const pending = new NodeSeekNotificationSearchIncomplete(
      { topicId: '52', commentId: 501, nextPage: 8, lastPage: 12, seedPage: 1 },
      createTestTopic('nodeseek', '52', { title: 'Topic', author: 'op' }),
      item.id,
      identityKey
    );
    const loadDetail = jest.fn<NotificationGateway['loadDetail']>(async (current) => {
      if (current.id === item.id) throw pending;
      return { notification: current, title: '通知', contentText: '另一个通知' };
    });
    const runtime = routeRuntime(notificationGateway({ loadDetail }));
    const navigation = detailNavigation();
    const tree = (current: ForumNotification) =>
      notificationDetailTree(runtime, { notification: current, identityKey, key: 'changing-detail', navigation });
    const view = await render(tree(item), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(view.getByRole('button', { name: '继续查找' })).toBeTruthy());
    await view.rerender(tree(other));
    await waitFor(() => expect(view.getByText('另一个通知')).toBeTruthy());
    await view.rerender(tree(item));
    await waitFor(() => expect(loadDetail.mock.calls.filter(([selected]) => selected.id === item.id)).toHaveLength(2));
    expect(loadDetail.mock.calls.every((call) => call[4] === undefined)).toBe(true);
  });

  it('cancels an in-flight read write when the confirmed account changes', async () => {
    let resolveWriteAccess!: (access: NotificationAdapterAccess) => void;
    let accessCalls = 0;
    const sourceAdapter: NotificationAdapter = {
      getCategories: jest.fn(async () => [{ id: 'all', label: '全部' }]),
      listPage: jest.fn(async () => completeNotificationPage()),
      readUnreadSnapshot: jest.fn(async () => ({
        total: 0,
        checkedAt: '2026-08-03T00:00:00Z'
      })),
      loadDetail: jest.fn(async (item: ForumNotification) => ({
        notification: item,
        title: '消息详情',
        contentText: '正文'
      })),
      replyToConversation: jest.fn(async () => ({ confirmed: true })),
      markRead: jest.fn(async () => ({ confirmed: true }))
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
        if (accessCalls === 1) return { identityKey: 'nodeseek:new-account', userId: 'new-account' };
        return new Promise<NotificationAdapterAccess>((resolve) => {
          resolveWriteAccess = resolve;
        });
      },
      sourceAllowed: () => true
    });
    let runtime = routeRuntime(gateway);
    const route = {
      key: 'notification-detail',
      name: 'NotificationDetail' as const,
      params: { notification, identityKey: 'nodeseek:new-account' }
    };
    const navigation = detailNavigation();
    const screen = () => (
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationDetailRoute navigation={navigation as never} route={route} />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );
    const view = await render(screen(), { wrapper: QueryTestWrapper });

    await waitFor(() => expect(accessCalls).toBe(2));
    runtime = {
      ...runtime,
      identityKeys: { nodeseek: 'nodeseek:next-account' },
      identitySignature: 'nodeseek:next-account'
    };
    await view.rerender(screen());
    resolveWriteAccess({ identityKey: 'nodeseek:next-account', userId: 'next-account' });

    await waitFor(() => expect(view.getByText(/账号状态已变化/)).toBeTruthy());
    await waitFor(() => expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(1));
    expect(runtime.refreshSnapshots).toHaveBeenCalledWith({
      source: 'nodeseek',
      identityKey: 'nodeseek:new-account',
      sessionEpoch: 0
    });
    expect(sourceAdapter.markRead).not.toHaveBeenCalled();
  });
});
