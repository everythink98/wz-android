import './mockMessageReplySheet';
import {
  mockListNavigationProps,
  mockDetailNavigationProps,
  mockHistoricalHtmlRender,
  notification,
  type FocusTestStackParamList,
  FocusTestStack,
  linuxDoDetailTree,
  MutableNotificationRuntime,
  routeRuntime,
  privateMessageRow
} from './notificationRouteFixture';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { NodeSeekNotificationSearchIncomplete } from '@/domain/forum/replySearchContinuation';
import { projectTestAccountSessions } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { createNavigationContainerRef, NavigationContainer, StackActions } from '@react-navigation/native';
import { focusManager } from '@tanstack/react-query';
import { Alert, Linking, Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import * as WebBrowser from 'expo-web-browser';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import type {
  ForumNotification,
  NotificationDetail,
  NotificationMarkResult,
  NotificationPage
} from '@/domain/notifications/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import type { Topic, TopicDetail } from '@/domain/forum/models';
import { notificationPageError } from '@/domain/notifications/notificationQuality';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { notificationSources } from '@/domain/forum/sourceCatalog';
import { createSiteSessionStates } from '@/domain/session/siteSessionState';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import { NotificationsRoute } from '@/features/notifications/NotificationRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { captureDiscoursePolicyRead, recordDiscoursePolicyReceipt } from '@/platform/query/discoursePolicyCache';
import { cleanupContentSourceQueries } from '@/app/useContentSourceQueryCleanup';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import type { NotificationAdapter, NotificationAdapterAccess } from '@/sources/notificationAdapter';
import { createNotificationGateway } from '@/sources/notificationGateway';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, fireEvent, render, waitFor, within } from '../render';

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
      ...routeRuntime({ loadDetail, markRead } as unknown as NotificationRouteRuntimeValue['gateway']),
      activeSources: ['linuxdo' as const],
      identityKeys: { linuxdo: 'linuxdo:7' }
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(linuxDoDetailTree(runtime, item, navigation), { wrapper: QueryTestWrapper });
    expect(await view.findByText('暂无聊天消息')).toBeTruthy();
    if (single) await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
    else expect(markRead).not.toHaveBeenCalled();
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
      const loadEarlierMessages = jest.fn<NotificationRouteRuntimeValue['gateway']['loadEarlierMessages']>(
        async () => ({
          messages: [{ id: '12', author: 'Bob', contentText: '更早的聊天消息', createdAt: null, mine: false }],
          olderCursor: null
        })
      );
      const markRead = jest.fn(async () => ({ confirmed: true }));
      const replyToConversation = jest
        .fn<NotificationRouteRuntimeValue['gateway']['replyToConversation']>()
        .mockRejectedValueOnce(Object.assign(new Error('回复校验未通过'), { serverRejected: true }))
        .mockImplementationOnce(async () => {
          sent = true;
          return { confirmed: true };
        });
      const runtime = {
        ...routeRuntime({
          loadDetail,
          loadEarlierMessages,
          markRead,
          replyToConversation
        } as unknown as NotificationRouteRuntimeValue['gateway']),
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
      expect(loadEarlierMessages).toHaveBeenCalledWith(item, '15', 'linuxdo:7', expect.anything());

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
        expect.anything()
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
      ...routeRuntime({ loadDetail, markRead } as unknown as NotificationRouteRuntimeValue['gateway']),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: access.identityKey },
      identitySignature: access.identityKey
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(linuxDoDetailTree(runtime, item, navigation), { wrapper: QueryTestWrapper });

    await view.findByText('讨论串摘要');
    expect(view.getByText('发来讨论串消息')).toBeTruthy();
    expect(view.getByText('此通知仅显示摘要。请前往原站查看讨论串或回复。')).toBeTruthy();
    expect(view.queryByTestId('notification-reply-dock')).toBeNull();
    expect(view.queryByLabelText('加载更早消息')).toBeNull();
    expect(view.queryByLabelText('加载更新消息')).toBeNull();
    expect(mockDetailNavigationProps.onRetryMark).toBeUndefined();
    expect(markRead).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('records stationary visible floors once and continues after a partial private read', async () => {
    appQueryClient.clear();
    focusManager.setFocused(true);
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      id: 'private-topic:201',
      kind: 'private-message',
      target: { type: 'private-conversation', conversationId: '201' }
    };
    const markRead = jest
      .fn<typeof notificationAdapters.linuxdo.markRead>()
      .mockResolvedValueOnce({ confirmed: true, remainingUnread: true })
      .mockResolvedValue({ confirmed: true });
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        linuxdo: {
          ...notificationAdapters.linuxdo,
          loadDetail: async () => ({
            notification: item,
            title: '私信',
            privateLastReadPostNumber: 1,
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
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7' }),
      privateAccessAllowed: () => true,
      sourceAllowed: () => true
    });
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo' as const],
      identityKeys: { linuxdo: 'linuxdo:7' }
    };
    const nav = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(linuxDoDetailTree(runtime, item, nav), { wrapper: QueryTestWrapper });
    try {
      await view.findByLabelText('回复私信');
      for (const floor of [2, 3]) {
        await act(async () => {
          mockDetailNavigationProps.onPrivateVisiblePosts!([floor]);
          await new Promise((resolve) => setTimeout(resolve, 1050));
        });
      }
      expect(markRead.mock.calls.map((args) => Object.keys(args[3]!.timings))).toEqual([['2'], ['3']]);
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });
  it.each(['list', 'topic', 'actor'] as const)(
    'ignores captured %s navigation after leaving the notification route and permits returning',
    async (source) => {
      appQueryClient.clear();
      const item = { ...notification, id: 'first', unread: false, actor: { id: '9', name: 'actor' } };
      const topic: Topic = {
        source: 'nodeseek',
        id: '42',
        title: 'Linked topic',
        author: 'actor',
        createdAt: '2026-10-24T00:00:00Z',
        url: 'https://www.nodeseek.com/post-42-1'
      };
      const gateway = {
        getCategories: jest.fn(async () => []),
        listAllPage: jest.fn(async () => ({ items: [item], errors: {}, nextCursors: {}, hasMore: false })),
        loadDetail: jest.fn(async () => ({ notification: item, title: 'Loaded detail', contentText: 'body', topic })),
        markRead: jest.fn(async () => ({ confirmed: true }))
      } as unknown as NotificationRouteRuntimeValue['gateway'];
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const view = await render(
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
      try {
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
      } finally {
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );
  it.each(['current', 'blur', 'background'] as const)(
    'handles a pending detail account check after %s without opening an obsolete login intent',
    async (change) => {
      appQueryClient.clear();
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
        await fireEvent.press(view.getByText('重试'));
        await fireEvent.press(view.getByText('重试'));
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
        await act(async () => {
          accountCheck.resolve({ status: 'anonymous', session: createSiteSessionStates().linuxdo });
          await accountCheck.promise;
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
      const tree = () => (
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationDetailRoute
              navigation={{ navigate: jest.fn(), setOptions: jest.fn() } as never}
              route={{
                key: 'detail',
                name: 'NotificationDetail',
                params: { notification: item, identityKey: 'linuxdo:7' }
              }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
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
            new Response(
              JSON.stringify({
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
            )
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
      appQueryClient.clear();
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
              return { items: [item], cursor: null, hasMore: false, quality: 'complete' };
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
        let running!: ReturnType<ReadRecovery['resume']>;
        await act(async () => {
          running = recovery!.resume(controller.signal);
        });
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

  async function renderLinuxDoHistory() {
    appQueryClient.clear();
    let size = 65;
    let failRead = false;
    const missingIds = new Set<string>();
    let pendingRead: Promise<void> | undefined;
    let malformedCursor: 'repeat' | 'empty-advance' | undefined;
    let runtime: NotificationRouteRuntimeValue;
    const requests: { url: URL; method: string; signal?: AbortSignal | null }[] = [];
    const item: ForumNotification = {
      source: 'linuxdo',
      id: 'pm:201',
      kind: 'private-message',
      actor: { id: 'bob', name: 'Bob' },
      title: '长私信',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation', conversationId: '201' }
    };
    const fetcher: Fetcher = async (input, init) => {
      const url = new URL(input);
      requests.push({ url, method: init?.method || 'GET', signal: init?.signal });
      const pending = pendingRead;
      pendingRead = undefined;
      await pending;
      if (failRead) throw new Error('会话读取失败');
      const posts = Array.from({ length: size }, (_, index) => ({
        id: 1000 + index,
        post_number: index + 1,
        username: index % 2 ? 'alice' : 'bob',
        cooked: `<p>历史消息 ${index + 1}</p>`,
        created_at: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString()
      })).filter((post) => !missingIds.has(String(post.id)));
      if (url.pathname === '/t/201/posts.json') {
        const ids = url.searchParams.getAll('post_ids[]');
        return new Response(
          JSON.stringify({ post_stream: { posts: posts.filter((post) => ids.includes(String(post.id))) } })
        );
      }
      if (url.pathname !== '/t/201.json') throw new Error(`Unexpected history request ${url.pathname}`);
      return new Response(
        JSON.stringify({
          id: 201,
          title: '长私信',
          slug: 'private-topic',
          archetype: 'private_message',
          details: { can_create_post: true },
          posts_count: size,
          created_at: '2026-10-01T00:00:00Z',
          post_stream: { stream: posts.map((post) => post.id), posts: posts.slice(0, 20) }
        })
      );
    };
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        linuxdo: {
          ...notificationAdapters.linuxdo,
          loadEarlierMessages: async (notification, cursor, access) => {
            const page = await notificationAdapters.linuxdo.loadEarlierMessages(notification, cursor, access);
            return malformedCursor === 'repeat'
              ? { ...page, olderCursor: cursor }
              : malformedCursor === 'empty-advance'
                ? { ...page, messages: [] }
                : page;
          }
        }
      },
      privateAccessAllowed: (source, identityKey) =>
        source === 'linuxdo' &&
        runtime.identityKeys.linuxdo === identityKey &&
        runtime.activeSources.includes('linuxdo'),
      readAccess: async () => ({ identityKey: 'linuxdo:7', userId: '7', username: 'alice', fetcher }),
      sourceAllowed: (source) => source === 'linuxdo'
    });
    const readEarlier = gateway.loadEarlierMessages.bind(gateway);
    const loadEarlier = jest.spyOn(gateway, 'loadEarlierMessages');
    runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7'
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const tree = () => linuxDoDetailTree(runtime, item, navigation);
    const view = await render(tree(), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(view.getByText('历史消息 65')).toBeTruthy());
    return {
      view,
      navigation,
      requests,
      loadEarlier,
      deferHistoryResponse() {
        const received = Promise.withResolvers<void>();
        const delivery = Promise.withResolvers<void>();
        loadEarlier.mockImplementationOnce(async (...args) => {
          try {
            return await readEarlier(...args);
          } finally {
            received.resolve();
            await delivery.promise;
          }
        });
        return { received: received.promise, release: delivery.resolve };
      },
      async refresh() {
        await act(async () => {
          await appQueryClient.refetchQueries({
            queryKey: forumQueryKeys.notificationDetail({
              source: 'linuxdo',
              identityKey: 'linuxdo:7',
              notificationId: item.id,
              sessionEpoch: 0
            }),
            exact: true
          });
        });
      },
      updateRuntime(changes: Partial<NotificationRouteRuntimeValue>) {
        runtime = { ...runtime, ...changes };
        return view.rerender(tree());
      },
      holdRead(value: Promise<void>) {
        pendingRead = value;
      },
      failRead(value: boolean) {
        failRead = value;
      },
      setSize(value: number) {
        size = value;
      },
      removeAnchor(value: string) {
        missingIds.add(value);
      },
      malformedCursor(value: typeof malformedCursor) {
        malformedCursor = value;
      }
    };
  }

  it('keeps loaded conversation HTML idle through separately committed draft edits', async () => {
    mockHistoricalHtmlRender.mockClear();
    const owner = await renderLinuxDoHistory();
    try {
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
      expect(new Set(mockHistoricalHtmlRender.mock.calls.map(([html]) => html)).size).toBe(65);
      await fireEvent.press(owner.view.getByLabelText('回复私信'));
      await waitFor(() => expect(owner.view.getByLabelText('私信回复内容')).toBeTruthy());
      const requestCount = owner.requests.length;
      mockHistoricalHtmlRender.mockClear();

      for (let index = 1; index <= 3; index += 1) {
        await fireEvent.changeText(owner.view.getByLabelText('私信回复内容'), `本机草稿 ${index}`);
      }

      expect(owner.view.getByLabelText('私信回复内容').props.value).toBe('本机草稿 3');
      expect(owner.requests).toHaveLength(requestCount);
      expect(owner.requests.every(({ method }) => method === 'GET')).toBe(true);
      expect(mockHistoricalHtmlRender).not.toHaveBeenCalled();

      owner.setSize(66);
      await owner.refresh();
      await waitFor(() => expect(owner.view.getByText('历史消息 66')).toBeTruthy());
      expect(mockHistoricalHtmlRender.mock.calls.some(([html]) => html.includes('历史消息 66'))).toBe(true);
      expect(owner.view.getByLabelText('私信回复内容').props.value).toBe('本机草稿 3');
      expect(owner.requests.every(({ method }) => method === 'GET')).toBe(true);
    } finally {
      await owner.view.unmount();
      appQueryClient.clear();
      mockHistoricalHtmlRender.mockClear();
    }
  });

  it('loads private history only on demand and retains its messages across latest-window refreshes', async () => {
    const owner = await renderLinuxDoHistory();
    expect(owner.requests).toHaveLength(2);
    expect(owner.view.queryByText('历史消息 6')).toBeNull();
    let settle!: () => void;
    owner.holdRead(
      new Promise<void>((resolve) => {
        settle = resolve;
      })
    );
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(1));
    await act(async () => {
      settle();
    });
    await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
    expect(owner.requests).toHaveLength(4);
    owner.failRead(true);
    await owner.refresh();
    expect(owner.view.getByText('历史消息 6')).toBeTruthy();
    owner.failRead(false);
    owner.setSize(67);
    await owner.refresh();
    expect(owner.view.getByText('历史消息 67')).toBeTruthy();
    expect(owner.view.getAllByText('历史消息 36')).toHaveLength(1);
    expect(owner.view.getByText('历史消息 6')).toBeTruthy();
    expect(owner.loadEarlier).toHaveBeenCalledTimes(1);
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.map((call) => call[1])).toEqual(['1035', '1005']);
    expect(owner.view.getByText('已到最早消息')).toBeTruthy();
  });

  it('does not reuse a private-history cursor before the new messages commit', async () => {
    const owner = await renderLinuxDoHistory();
    const button = owner.view.getByLabelText('加载更早消息');
    await act(async () => {
      await fireEvent.press(button);
      await owner.loadEarlier.mock.results[0].value;
      await fireEvent.press(button);
    });
    expect(owner.loadEarlier.mock.calls.map((call) => call[1])).toEqual(['1035']);
    await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.map((call) => call[1])).toEqual(['1035', '1005']);
  });

  it('retries a failed private-history cursor and can rebuild a deleted anchor without discarding readable messages on failure', async () => {
    const owner = await renderLinuxDoHistory();
    owner.failRead(true);
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText(/更早消息读取失败/)).toBeTruthy());
    expect(owner.view.getByText('历史消息 65')).toBeTruthy();
    owner.failRead(false);
    owner.removeAnchor('1035');
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(owner.view.getByLabelText('重新读取会话').props.accessibilityState.disabled).toBe(false)
    );
    expect(owner.loadEarlier.mock.calls.map((call) => call[1])).toEqual(['1035', '1035']);
    await fireEvent.press(owner.view.getByLabelText('重新读取会话'));
    await waitFor(() => expect(owner.view.getByText('历史消息 35')).toBeTruthy());
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 5')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1034');
  });

  it('replaces the refreshed private-message tail while retaining earlier history and chronological order', async () => {
    const owner = await renderLinuxDoHistory();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
    owner.removeAnchor('1049');
    await owner.refresh();
    expect(owner.view.queryByText('历史消息 50')).toBeNull();
    expect(owner.view.getAllByText(/^历史消息 \d+$/).map((message) => message.props.children)).toEqual(
      Array.from({ length: 60 }, (_, index) => index + 6)
        .filter((number) => number !== 50)
        .map((number) => `历史消息 ${number}`)
    );
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1005');
  });

  it('rebuilds an overlapping latest window when its new boundary cannot preserve the previous prefix safely', async () => {
    const owner = await renderLinuxDoHistory();
    owner.removeAnchor('1035');
    owner.removeAnchor('1049');
    owner.setSize(66);
    await owner.refresh();
    expect(owner.view.queryByText('历史消息 36')).toBeNull();
    expect(owner.view.queryByText('历史消息 50')).toBeNull();
    expect(owner.view.getAllByText(/^历史消息 \d+$/).map((message) => message.props.children)).toEqual(
      Array.from({ length: 32 }, (_, index) => index + 35)
        .filter((number) => number !== 36 && number !== 50)
        .map((number) => `历史消息 ${number}`)
    );
    expect(owner.view.getByText(/最新消息范围已变化/)).toBeTruthy();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 5')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1034');
  });

  it('restarts a disjoint private-message window so intervening messages remain reachable', async () => {
    const owner = await renderLinuxDoHistory();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
    owner.setSize(105);
    await owner.refresh();
    expect(owner.view.queryByText('历史消息 6')).toBeNull();
    expect(owner.view.getByText(/最新消息与已加载历史不连续/)).toBeTruthy();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 66')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1075');
  });

  it('discards an older response after a concurrent latest read rebuilds the conversation window', async () => {
    const owner = await renderLinuxDoHistory();
    let settle!: () => void;
    owner.holdRead(
      new Promise<void>((resolve) => {
        settle = resolve;
      })
    );
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(1));
    const pending = owner.loadEarlier.mock.results[0].value;
    owner.setSize(105);
    await owner.refresh();
    expect(owner.loadEarlier.mock.calls[0][3]?.aborted).toBe(true);
    await act(async () => {
      settle();
      await Promise.resolve(pending).catch(() => undefined);
    });
    expect(owner.view.queryByText('历史消息 6')).toBeNull();
    expect(owner.view.getByText('历史消息 105')).toBeTruthy();
    await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
    await waitFor(() => expect(owner.view.getByText('历史消息 66')).toBeTruthy());
    expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1075');
  });

  it.each(
    (['blur', 'background', 'account', 'epoch', 'access'] as const).flatMap((change) =>
      (['pending HTTP', 'completed HTTP'] as const).map((timing) => ({ change, timing }))
    )
  )(
    'cancels private-history reads on $change with $timing and keeps late results from releasing a replacement request',
    async ({ change, timing }) => {
      const owner = await renderLinuxDoHistory();
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
      const transport = Promise.withResolvers<void>();
      const previous = owner.deferHistoryResponse();
      const requestIndex = owner.requests.length;
      if (timing === 'pending HTTP') owner.holdRead(transport.promise);
      let settleReplacement: (() => void) | undefined;
      try {
        await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
        await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(owner.requests[requestIndex]?.signal).toBeDefined());
        if (timing === 'completed HTTP') await previous.received;
        const pending = owner.loadEarlier.mock.results[1].value;
        const deliverPrevious = async () => {
          transport.resolve();
          previous.release();
          if (timing === 'pending HTTP') await expect(pending).rejects.toThrow(/取消|abort/i);
          else {
            await expect(pending).resolves.toMatchObject({
              messages: expect.arrayContaining([expect.objectContaining({ id: '1000' })])
            });
          }
        };
        if (change === 'blur')
          await act(async () => {
            owner.navigation.navigate('Other');
          });
        if (change === 'background')
          await act(async () => {
            focusManager.setFocused(false);
          });
        if (change === 'account')
          await owner.updateRuntime({ identityKeys: { linuxdo: 'linuxdo:8' }, identitySignature: 'linuxdo:8' });
        if (change === 'epoch')
          await owner.updateRuntime({ sessionEpochs: { ...initialForumSessionEpochs, linuxdo: 1 } });
        if (change === 'access') await owner.updateRuntime({ activeSources: [] });
        expect(owner.loadEarlier.mock.calls[1][3]?.aborted).toBe(true);
        if (timing === 'pending HTTP') expect(owner.requests[requestIndex]?.signal?.aborted).toBe(true);
        if (change === 'blur' || change === 'access') owner.setSize(66);
        if (change === 'blur')
          await act(async () => {
            owner.navigation.goBack();
          });
        if (change === 'background')
          await act(async () => {
            focusManager.setFocused(true);
          });
        if (change === 'access') await owner.updateRuntime({ activeSources: ['linuxdo'] });
        expect(owner.view.queryByText('历史消息 1')).toBeNull();
        if (change === 'blur' || change === 'background' || change === 'access') {
          await waitFor(() => expect(owner.view.getByText('历史消息 6')).toBeTruthy());
          if (change === 'blur' || change === 'access') {
            await waitFor(() => expect(owner.view.getByText('历史消息 66')).toBeTruthy());
          }
          owner.holdRead(
            new Promise<void>((resolve) => {
              settleReplacement = resolve;
            })
          );
          await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
          await waitFor(() => expect(owner.loadEarlier).toHaveBeenCalledTimes(3));
          await act(deliverPrevious);
          expect(owner.view.getByLabelText('加载更早消息')).toBeDisabled();
          expect(owner.loadEarlier.mock.calls[2][3]?.aborted).toBe(false);
          expect(owner.view.queryByText('历史消息 1')).toBeNull();
          await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
          expect(owner.loadEarlier).toHaveBeenCalledTimes(3);
          await act(async () => settleReplacement?.());
          await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
          expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1005');
        } else {
          await act(deliverPrevious);
          expect(owner.view.queryByText('历史消息 1')).toBeNull();
        }
      } finally {
        transport.resolve();
        previous.release();
        settleReplacement?.();
        await owner.view.unmount();
        focusManager.setFocused(true);
      }
    }
  );

  it.each(['repeat', 'empty-advance'] as const)(
    'does not auto-fetch a private-history page with a %s cursor response',
    async (kind) => {
      const owner = await renderLinuxDoHistory();
      owner.malformedCursor(kind);
      await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
      if (kind === 'repeat') {
        await waitFor(() => expect(owner.view.getByText(/历史游标重复/)).toBeTruthy());
        expect(owner.view.queryByLabelText('加载更早消息')).toBeNull();
      } else {
        await waitFor(() =>
          expect(owner.view.getByLabelText('加载更早消息').props.accessibilityState.disabled).toBe(false)
        );
        owner.malformedCursor(undefined);
        await fireEvent.press(owner.view.getByLabelText('加载更早消息'));
        await waitFor(() => expect(owner.view.getByText('历史消息 1')).toBeTruthy());
        expect(owner.loadEarlier.mock.calls.at(-1)?.[1]).toBe('1005');
      }
      expect(owner.loadEarlier).toHaveBeenCalledTimes(kind === 'repeat' ? 1 : 2);
    }
  );

  async function renderAnnouncementPolicy(initiallyAccepted = false) {
    appQueryClient.clear();
    let accepted = initiallyAccepted;
    let revoked = false;
    let runtime: NotificationRouteRuntimeValue;
    let failRead = false;
    let response = { success: 'OK' };
    let applyUnconfirmedWrite = false;
    let pendingWrite: Promise<void> | undefined;
    const writes: { path: string; body: string; signal: AbortSignal | null | undefined }[] = [];
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      id: 'announcement',
      kind: 'system',
      unread: false,
      actor: { id: 'admin', name: '公告作者' },
      title: '社区准则更新公告',
      target: { type: 'topic-post', topicId: '293017', postId: '77', url: 'https://linux.do/t/topic/293017' }
    };
    const readPolicy = (): DiscoursePostPolicy => ({
      postId: '77',
      version: '2604181600',
      acceptLabel: '我已知晓此更新内容',
      revokeLabel: '等我再仔细阅读一番',
      accepted,
      revoked,
      canAccept: !accepted,
      canRevoke: accepted
    });
    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      prepareRequestToSend(init);
      if (path === '/session/csrf') return new Response(JSON.stringify({ csrf: 'policy-test-csrf' }));
      if (path === '/policy/accept' || path === '/policy/unaccept') {
        expect(init?.method).toBe('PUT');
        writes.push({ path, body: String(init?.body), signal: init?.signal });
        await pendingWrite;
        if (response.success === 'OK' || applyUnconfirmedWrite) {
          accepted = path === '/policy/accept';
          revoked = !accepted;
        }
        return new Response(JSON.stringify(response));
      }
      throw new Error(`Unexpected policy request: ${path}`);
    });
    const markRead = jest.fn(async () => ({ confirmed: true }));
    const loadDetail = jest.fn(async () => {
      if (failRead) throw new Error('公告最新状态暂不可用');
      return {
        notification: item,
        title: item.title,
        contentHtml: '<p>请阅读更新内容后确认。</p>',
        policy: readPolicy()
      };
    });
    const gateway = createNotificationGateway({
      adapters: { ...notificationAdapters, linuxdo: { ...notificationAdapters.linuxdo, loadDetail, markRead } },
      privateAccessAllowed: (source, identityKey) =>
        source === 'linuxdo' &&
        runtime.identityKeys.linuxdo === identityKey &&
        runtime.activeSources.includes('linuxdo'),
      readAccess: async () => ({ identityKey: 'linuxdo:7', username: 'policy-reader', userId: '7', fetcher }),
      sourceAllowed: (source) => source === 'linuxdo'
    });
    runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7'
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const tree = () => linuxDoDetailTree(runtime, item, navigation);
    const view = await render(tree(), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(view.getByText('阅读确认')).toBeTruthy());
    return {
      view,
      navigation,
      markRead,
      writes,
      loadDetail,
      queryKey: forumQueryKeys.notificationDetail({
        source: 'linuxdo',
        identityKey: 'linuxdo:7',
        notificationId: item.id,
        sessionEpoch: 0
      }),
      updateRuntime(changes: Partial<NotificationRouteRuntimeValue>) {
        runtime = { ...runtime, ...changes };
        return view.rerender(tree());
      },
      holdWrite(value: Promise<void>) {
        pendingWrite = value;
      },
      failRead(value: boolean) {
        failRead = value;
      },
      respond(value: { success: string }, applyWrite = false) {
        response = value;
        applyUnconfirmedWrite = applyWrite;
      }
    };
  }

  it('confirms an already-read announcement through its policy without duplicate submissions', async () => {
    const owner = await renderAnnouncementPolicy();
    let settle!: () => void;
    owner.holdWrite(
      new Promise<void>((resolve) => {
        settle = resolve;
      })
    );
    expect(owner.markRead).not.toHaveBeenCalled();
    expect(owner.view.getByText('尚未确认阅读当前版本')).toBeTruthy();
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await waitFor(() => expect(owner.writes).toHaveLength(1));
    expect(owner.writes[0]).toMatchObject({ path: '/policy/accept', body: 'post_id=77' });
    expect(owner.view.getByText('尚未确认阅读当前版本')).toBeTruthy();
    await act(async () => {
      settle();
    });
    await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
    expect(owner.markRead).not.toHaveBeenCalled();
    expect(owner.view.getByLabelText('等我再仔细阅读一番')).toBeTruthy();
  });

  it('keeps an unconfirmed policy result retryable without claiming acceptance', async () => {
    const owner = await renderAnnouncementPolicy();
    owner.respond({ success: 'unconfirmed' });
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await waitFor(() => expect(owner.view.getByText('原站尚未明确确认操作结果，请刷新公告核对')).toBeTruthy());
    expect(owner.view.getByText('尚未确认阅读当前版本')).toBeTruthy();
    expect(owner.writes).toHaveLength(1);
    owner.respond({ success: 'OK' });
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
    expect(owner.writes).toHaveLength(2);
  });

  it('clears an uncertain policy response only after the authoritative read confirms the requested acceptance', async () => {
    const owner = await renderAnnouncementPolicy();
    owner.respond({ success: 'unconfirmed' }, true);
    const write = Promise.withResolvers<void>();
    owner.holdWrite(write.promise);
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await waitFor(() => expect(owner.writes).toHaveLength(1));
    expect(owner.view.getByText('尚未确认阅读当前版本')).toBeTruthy();
    await act(async () => {
      write.resolve();
    });
    await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
    expect(owner.loadDetail).toHaveBeenCalledTimes(2);
    expect(owner.view.queryByText('原站尚未明确确认操作结果，请刷新公告核对')).toBeNull();
    expect(owner.view.getByLabelText('等我再仔细阅读一番').props.accessibilityState.disabled).toBe(false);
  });

  it('holds stale policy controls until a confirmed submission can be read back', async () => {
    const owner = await renderAnnouncementPolicy();
    const topicKey = forumQueryKeys.topic({
      source: 'linuxdo',
      topicId: '293017',
      scope: initialForumSessionEpochs,
      readPlanScope: `authenticated:${initialForumSessionEpochs.linuxdo}`
    });
    const cachedTopic: TopicDetail = {
      source: 'linuxdo',
      id: '293017',
      title: '社区准则更新公告',
      author: 'admin',
      url: 'https://linux.do/t/topic/293017',
      createdAt: '',
      contentHtml: '<p>公告</p>',
      replies: [],
      policy: appQueryClient.getQueryData<NotificationDetail>(owner.queryKey)?.policy
    };
    appQueryClient.setQueryData(topicKey, cachedTopic);
    owner.failRead(true);
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await waitFor(() => expect(owner.view.getByText('暂时无法读取原站最新状态，请重试读取消息后核对。')).toBeTruthy());
    expect(owner.view.getByLabelText('我已知晓此更新内容').props.accessibilityState.disabled).toBe(true);
    expect(owner.view.getByText('尚未确认阅读当前版本')).toBeTruthy();
    expect(appQueryClient.getQueryData<TopicDetail>(topicKey)?.policy?.accepted).toBe(false);
    owner.failRead(false);
    await fireEvent.press(owner.view.getByRole('button', { name: '重试读取消息' }));
    await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
    expect(appQueryClient.getQueryData<TopicDetail>(topicKey)?.policy?.accepted).toBe(true);
    expect(owner.writes).toHaveLength(1);
  });

  it('discards an announcement revocation confirmation after leaving its page', async () => {
    const owner = await renderAnnouncementPolicy(true);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    try {
      await fireEvent.press(owner.view.getByLabelText('等我再仔细阅读一番'));
      const confirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '撤销确认')?.onPress;
      expect(confirm).toBeDefined();
      await act(async () => {
        owner.navigation.navigate('Other');
      });
      await act(async () => {
        confirm?.();
      });
      expect(owner.writes).toHaveLength(0);
    } finally {
      alert.mockRestore();
    }
  });

  it('does not resubmit an acknowledged announcement from stale data after re-enabling linux.do', async () => {
    const owner = await renderAnnouncementPolicy();
    const firstRead = Promise.withResolvers<void>();
    const initialRead = owner.loadDetail.mock.results[0];
    if (initialRead?.type !== 'return') throw new Error('Expected the opening announcement read');
    const detail = await initialRead.value;
    owner.loadDetail.mockImplementationOnce(async () => {
      await firstRead.promise;
      return detail;
    });
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await waitFor(() => expect(owner.view.getByText('阅读确认已提交，正在核对原站状态。')).toBeTruthy());
    expect(owner.writes).toHaveLength(1);

    await act(async () => {
      owner.navigation.reset({ index: 0, routes: [{ name: 'Other' }] });
    });
    expect(owner.view.getByText('其他页面')).toBeTruthy();
    const enabled = { enabledSources: ['linuxdo', 'nodeseek'] as const, enabledSourcesKey: 'linuxdo|nodeseek' };
    const disabled = { enabledSources: ['nodeseek'] as const, enabledSourcesKey: 'nodeseek' };
    cleanupContentSourceQueries(appQueryClient, enabled, disabled);
    cleanupContentSourceQueries(appQueryClient, disabled, enabled);
    owner.loadDetail.mockResolvedValueOnce(detail);
    await act(async () => {
      owner.navigation.navigate('NotificationDetail', { notification: detail.notification, identityKey: 'linuxdo:7' });
    });
    try {
      await waitFor(() => expect(owner.view.getByLabelText('我已知晓此更新内容')).toBeTruthy());
      const action = owner.view.getByLabelText('我已知晓此更新内容');
      await fireEvent.press(action);
      expect(owner.writes).toHaveLength(1);
      expect(action.props.accessibilityState.disabled).toBe(true);
      expect(owner.view.getByText('阅读确认已提交，正在核对原站状态。')).toBeTruthy();
    } finally {
      await act(async () => {
        firstRead.resolve();
      });
    }

    expect(owner.view.getByLabelText('我已知晓此更新内容').props.accessibilityState.disabled).toBe(true);
    await act(async () => {
      await appQueryClient.refetchQueries({ queryKey: owner.queryKey, exact: true });
    });
    await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
    expect(owner.writes).toHaveLength(1);
  });

  it('blocks an old announcement version while the same post has a newer acknowledgement to reconcile', async () => {
    const owner = await renderAnnouncementPolicy(true);
    const account = { identityKey: 'linuxdo:7', sessionEpoch: 0 };
    const initial = owner.loadDetail.mock.results[0];
    if (initial?.type !== 'return') throw new Error('Opening announcement read missing');
    const stale = await initial.value;
    const newer = { ...stale.policy, version: '2604181601', revokeLabel: '撤销新版阅读确认' };
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    try {
      await act(async () => owner.navigation.reset({ index: 0, routes: [{ name: 'Other' }] }));
      recordDiscoursePolicyReceipt(appQueryClient, account, {
        postId: newer.postId,
        version: newer.version,
        accepted: true
      });
      owner.loadDetail.mockImplementationOnce(async () => {
        readStarted.resolve();
        await releaseRead.promise;
        return { ...stale, policy: newer };
      });
      await act(async () =>
        owner.navigation.navigate('NotificationDetail', { notification: stale.notification, identityKey: 'linuxdo:7' })
      );
      await readStarted.promise;
      const action = owner.view.getByLabelText('等我再仔细阅读一番');
      expect(action.props.accessibilityState.disabled).toBe(true);
      await fireEvent.press(action);
      expect(alert).not.toHaveBeenCalled();
      expect(owner.writes).toHaveLength(0);
    } finally {
      await act(async () => releaseRead.resolve());
      alert.mockRestore();
    }
    await waitFor(() =>
      expect(owner.view.getByLabelText('撤销新版阅读确认').props.accessibilityState.disabled).toBe(false)
    );
  });

  it('keeps the authoritative announcement result when an older GET settles after cross-entry readback', async () => {
    const owner = await renderAnnouncementPolicy();
    const account = { identityKey: 'linuxdo:7', sessionEpoch: 0 };
    const topicId = '293017';
    const topicKey = forumQueryKeys.topic({
      source: 'linuxdo',
      topicId,
      scope: initialForumSessionEpochs,
      readPlanScope: 'authenticated:0'
    });
    const initial = owner.loadDetail.mock.results[0];
    if (initial?.type !== 'return') throw new Error('Opening announcement read missing');
    const stale = await initial.value;
    const accepted = { ...stale.policy, accepted: true, canAccept: false, canRevoke: true };
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    owner.loadDetail.mockImplementationOnce(async () => {
      readStarted.resolve();
      await releaseRead.promise;
      return { ...stale, contentText: '先前请求返回的公告正文' };
    });
    appQueryClient.setQueryData<TopicDetail>(topicKey, {
      source: 'linuxdo',
      id: topicId,
      title: stale.title,
      author: 'author',
      url: 'https://linux.do/t/293017',
      createdAt: '',
      contentHtml: stale.contentHtml,
      replies: [],
      policy: stale.policy
    });
    let slowRead!: Promise<void>;
    await act(async () => {
      slowRead = appQueryClient.refetchQueries({ queryKey: owner.queryKey, exact: true });
      await readStarted.promise;
    });
    try {
      await act(async () => {
        recordDiscoursePolicyReceipt(appQueryClient, account, {
          postId: accepted.postId,
          version: accepted.version,
          accepted: true
        });
        captureDiscoursePolicyRead(appQueryClient, account, topicId)({ policy: accepted });
      });
      expect(appQueryClient.getQueryData<TopicDetail>(topicKey)?.policy?.accepted).toBe(true);
      expect(appQueryClient.getQueryData<NotificationDetail>(owner.queryKey)?.policy?.accepted).toBe(true);
    } finally {
      await act(async () => {
        releaseRead.resolve();
        await slowRead;
      });
    }
    expect(await owner.view.findByText('先前请求返回的公告正文')).toBeTruthy();
    expect(appQueryClient.getQueryData<TopicDetail>(topicKey)?.policy?.accepted).toBe(true);
    expect(appQueryClient.getQueryData<NotificationDetail>(owner.queryKey)?.policy?.accepted).toBe(true);
    expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy();
  });

  it('revokes an announcement only once when its action and native confirmation are pressed twice', async () => {
    const owner = await renderAnnouncementPolicy(true);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const write = Promise.withResolvers<void>();
    owner.holdWrite(write.promise);
    try {
      await fireEvent.press(owner.view.getByLabelText('等我再仔细阅读一番'));
      await fireEvent.press(owner.view.getByLabelText('等我再仔细阅读一番'));
      expect(alert).toHaveBeenCalledTimes(1);
      expect(owner.writes).toHaveLength(0);
      const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.text === '撤销确认')?.onPress;
      expect(confirm).toBeDefined();
      await act(async () => {
        confirm?.();
        confirm?.();
      });
      await waitFor(() => expect(owner.writes).toHaveLength(1));
      expect(owner.writes[0]).toMatchObject({ path: '/policy/unaccept', body: 'post_id=77' });
      expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy();
      await act(async () => {
        write.resolve();
      });
      await waitFor(() => expect(owner.view.getByText('已撤销阅读确认')).toBeTruthy());
      expect(owner.writes).toHaveLength(1);
      expect(owner.view.getByLabelText('我已知晓此更新内容')).toBeTruthy();
    } finally {
      write.resolve();
      alert.mockRestore();
    }
  });

  it('reopens announcement revocation confirmation after Android dismiss without letting stale callbacks cancel or double-submit', async () => {
    const owner = await renderAnnouncementPolicy(true);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const write = Promise.withResolvers<void>();
    owner.holdWrite(write.promise);
    try {
      await fireEvent.press(owner.view.getByLabelText('等我再仔细阅读一番'));
      expect(alert).toHaveBeenCalledTimes(1);
      const firstButtons = alert.mock.calls[0]?.[2];
      const firstOptions = alert.mock.calls[0]?.[3];
      expect(firstOptions?.onDismiss).toBeDefined();

      // Dismissed/replaced by another Android dialog: release immediately without writing.
      await act(async () => {
        firstOptions?.onDismiss?.();
      });
      expect(owner.writes).toHaveLength(0);

      // Immediately reopenable on the same page; explicit cancel writes 0 times.
      await fireEvent.press(owner.view.getByLabelText('等我再仔细阅读一番'));
      expect(alert).toHaveBeenCalledTimes(2);
      const secondCancel = alert.mock.calls[1]?.[2]?.find((button) => button.text === '取消')?.onPress;
      await act(async () => {
        secondCancel?.();
      });
      expect(owner.writes).toHaveLength(0);

      // Reopen a third time; stale callbacks from dialog #1 must not close dialog #3 or write.
      await fireEvent.press(owner.view.getByLabelText('等我再仔细阅读一番'));
      expect(alert).toHaveBeenCalledTimes(3);
      await act(async () => {
        firstOptions?.onDismiss?.();
        firstButtons?.find((button) => button.text === '取消')?.onPress?.();
        firstButtons?.find((button) => button.text === '撤销确认')?.onPress?.();
      });
      expect(owner.writes).toHaveLength(0);

      // Confirm dialog #3, followed by Android onDismiss while in flight: must write once and complete.
      const thirdConfirm = alert.mock.calls[2]?.[2]?.find((button) => button.text === '撤销确认')?.onPress;
      const thirdDismiss = alert.mock.calls[2]?.[3]?.onDismiss;
      await act(async () => {
        thirdConfirm?.();
        thirdDismiss?.();
        thirdConfirm?.();
      });
      await waitFor(() => expect(owner.writes).toHaveLength(1));
      await act(async () => {
        write.resolve();
      });
      await waitFor(() => expect(owner.view.getByText('已撤销阅读确认')).toBeTruthy());
      expect(owner.writes).toHaveLength(1);
    } finally {
      write.resolve();
      alert.mockRestore();
    }
  });

  it.each(['background', 'account'] as const)(
    'ignores a late announcement policy response after %s changes',
    async (change) => {
      focusManager.setFocused(true);
      const owner = await renderAnnouncementPolicy();
      const write = Promise.withResolvers<void>();
      owner.holdWrite(write.promise);
      try {
        await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
        await waitFor(() => expect(owner.writes).toHaveLength(1));
        const reads = owner.loadDetail.mock.calls.length;
        if (change === 'background')
          await act(async () => {
            focusManager.setFocused(false);
          });
        else await owner.updateRuntime({ identityKeys: { linuxdo: 'linuxdo:8' }, identitySignature: 'linuxdo:8' });
        expect(owner.writes[0]?.signal?.aborted).toBe(true);
        await act(async () => {
          write.resolve();
        });
        expect(owner.loadDetail).toHaveBeenCalledTimes(reads);
        expect(appQueryClient.getQueryData<{ policy: DiscoursePostPolicy }>(owner.queryKey)?.policy.accepted).toBe(
          false
        );
        expect(owner.view.queryByText('已确认阅读当前版本')).toBeNull();
        if (change === 'background') {
          await act(async () => {
            focusManager.setFocused(true);
          });
          await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
        } else {
          expect(owner.view.getByText('账号状态已变化，请返回消息列表重新打开。')).toBeTruthy();
        }
        expect(owner.writes).toHaveLength(1);
      } finally {
        write.resolve();
        await owner.view.unmount();
        focusManager.setFocused(true);
      }
    }
  );
  async function renderProfileConversation(
    initialRows: ReturnType<typeof privateMessageRow>[],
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
    const item: ForumNotification = {
      source: 'nodeseek',
      id: 'conversation:9',
      kind: 'private-message',
      actor: { id: '9', name: '张三' },
      title: '张三',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation', conversationId: '9' }
    };
    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/notification/message/with/9') {
        if (failNextRead) {
          failNextRead = false;
          return new Response(JSON.stringify({ success: false, message: '会话暂不可用' }), { status: 503 });
        }
        const response = new Response(JSON.stringify({ msgArray: rows }));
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
        return new Response(JSON.stringify({ success: true }));
      }
      if (path === '/api/notification/unread-count') {
        return new Response(
          JSON.stringify({
            atMe: 0,
            reply: 0,
            message: rows.filter((row) => !row.viewed && !serverConfirmedIds.has(row.id)).length
          })
        );
      }
      throw new Error(`Unexpected private-message request: ${path}`);
    });
    const gateway = createNotificationGateway({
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
    const view = await render(tree(), { wrapper: QueryTestWrapper });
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
      setRows: (next: ReturnType<typeof privateMessageRow>[]) => {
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
      appQueryClient.clear();
      let page: NotificationPage = {
        quality: 'complete',
        items: [notification],
        cursor: null,
        hasMore: false,
        historyNotice: '仅提供近期消息'
      };
      const readPage = jest.fn(async () => page);
      const gateway = {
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
      } as unknown as NotificationRouteRuntimeValue['gateway'];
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
      const view = await render(tree(), { wrapper: QueryTestWrapper });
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
      page = { quality: 'complete', items: [{ ...notification, title: '恢复后的消息' }], cursor: null, hasMore: false };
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
      expect(view.queryByText('恢复后的消息')).toBeNull();
      expect(view.queryByText('部分有效消息')).toBeNull();
      await act(async () => newAccountRead.resolve(page));
      await waitFor(() => expect(view.getByText(/消息内容无法解析，请重试/)).toBeTruthy());
      expect(view.queryByText('恢复后的消息')).toBeNull();
      expect(view.queryByText('部分有效消息')).toBeNull();
    }
  );

  async function renderReadLifecycle(markRead: NotificationRouteRuntimeValue['gateway']['markRead']) {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    appQueryClient.clear();
    const detail = { notification, title: 'Read lifecycle', contentText: 'detail' };
    const loadDetail = jest.fn(async () => ({ ...detail }));
    const gateway = { loadDetail, markRead } as unknown as NotificationRouteRuntimeValue['gateway'];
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
        .fn<NotificationRouteRuntimeValue['gateway']['markRead']>()
        .mockImplementationOnce(
          (_item, _detail, _identity, signal) =>
            new Promise((_resolve, reject) => {
              signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            })
        )
        .mockResolvedValue({ confirmed: true });
      const { runtime, updateRuntime } = await renderReadLifecycle(markRead);
      await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
      await act(async () => {
        await updateRuntime(
          change === 'identity-pending'
            ? { ...runtime, identityKeys: {}, activeSources: [] }
            : { ...runtime, enabledNotificationSources: [], activeSources: [] }
        );
      });
      expect(markRead.mock.calls[0][3]!.aborted).toBe(true);
      await waitFor(() => expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(1));
      await act(async () => {
        await updateRuntime(runtime);
      });
      await waitFor(() => expect(markRead).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(2));
    }
  );

  it('retries a canceled read on returning to the same detail instance and keeps confirmation', async () => {
    const markRead = jest
      .fn<NotificationRouteRuntimeValue['gateway']['markRead']>()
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

  it.each(['failure', 'unconfirmed'] as const)(
    'allows explicit retry after %s without retrying on detail refresh',
    async (failure) => {
      const markRead = jest.fn<NotificationRouteRuntimeValue['gateway']['markRead']>();
      if (failure === 'failure') markRead.mockRejectedValueOnce(new Error('offline'));
      else markRead.mockResolvedValueOnce({ confirmed: false, message: 'unknown' });
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof markRead>>>();
      markRead.mockReturnValueOnce(pending.promise);
      const { view, loadDetail } = await renderReadLifecycle(markRead);
      await waitFor(() => expect(view.getByLabelText('重试已读状态')).toBeTruthy());
      await act(async () => {
        await appQueryClient.invalidateQueries({
          queryKey: forumQueryKeys.notificationDetail({
            source: notification.source,
            identityKey: 'nodeseek:new-account',
            notificationId: notification.id,
            sessionEpoch: 0
          })
        });
      });
      expect(markRead).toHaveBeenCalledTimes(1);
      const before = loadDetail.mock.calls.length;
      await fireEvent.press(view.getByLabelText('重试已读状态'));
      await fireEvent.press(view.getByLabelText('重试已读状态'));
      await waitFor(() => expect(markRead).toHaveBeenCalledTimes(2));
      expect(loadDetail).toHaveBeenCalledTimes(before + 1);
      const signal = markRead.mock.calls[1][3]!;
      await act(async () => {
        await appQueryClient.invalidateQueries({
          queryKey: forumQueryKeys.notificationDetail({
            source: notification.source,
            identityKey: 'nodeseek:new-account',
            notificationId: notification.id,
            sessionEpoch: 0
          })
        });
      });
      expect(signal.aborted).toBe(false);
      await act(async () => {
        pending.resolve({ confirmed: true });
        await pending.promise;
      });
      await waitFor(() => expect(view.queryByLabelText('重试已读状态')).toBeNull());
      expect(markRead).toHaveBeenCalledTimes(2);
    }
  );

  it('ignores an old canceled result and keeps a new confirmation when reconciliation fails', async () => {
    const old = Promise.withResolvers<{ confirmed: boolean; message?: string }>();
    const current = Promise.withResolvers<{ confirmed: boolean }>();
    const markRead = jest
      .fn<NotificationRouteRuntimeValue['gateway']['markRead']>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    const { navigation, view, runtime } = await renderReadLifecycle(markRead);
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
    await act(async () => navigation.navigate('Other'));
    await act(async () => navigation.goBack());
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(2));
    jest.mocked(runtime.refreshSnapshots).mockRejectedValue(new Error('snapshot offline'));
    await act(async () => {
      current.resolve({ confirmed: true });
      await current.promise;
    });
    await act(async () => {
      old.resolve({ confirmed: false, message: 'old failure' });
      await old.promise;
    });
    expect(view.queryByText('old failure')).toBeNull();
    expect(view.queryByLabelText('重试已读状态')).toBeNull();
    await act(async () => navigation.navigate('Other'));
    await act(async () => navigation.goBack());
    expect(markRead).toHaveBeenCalledTimes(2);
  });
  it('reconciles a written NodeSeek receipt without restarting the first linux.do unread GET', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    appQueryClient.clear();
    let persisted: string | null = null;
    jest.mocked(AsyncStorage.getItem).mockImplementation(async () => persisted);
    jest.mocked(AsyncStorage.setItem).mockImplementation(async (_key, value) => {
      persisted = value;
    });
    const linuxDoSnapshot = Promise.withResolvers<Response>();
    const linuxDoUnread = (count: number) =>
      new Response(
        JSON.stringify({ current_user: { username: 'reader', grouped_unread_notifications: { 2: count } } })
      );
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
        return new Response(JSON.stringify({ atMe: 0, reply: unread, message: 0 }));
      }
      if (parsed.pathname.endsWith('/markViewed')) {
        expect(init?.method).toBe('POST');
        markCalls++;
        unread = 1;
        return new Response(JSON.stringify({ success: true }));
      }
      return new Response(JSON.stringify({ data: [] }));
    });
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: [],
          isVerifying: false,
          currentUser: { source: 'nodeseek', id: '41', username: 'reader', url: 'https://www.nodeseek.com/space/41' }
        },
        linuxdo: {
          site: 'linuxdo',
          status: 'logged-in',
          cookieSummary: [],
          isVerifying: false,
          currentUser: { source: 'linuxdo', id: '42', username: 'reader', url: 'https://linux.do/u/reader' }
        }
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
      await act(async () => {
        linuxDoSnapshot.resolve(linuxDoUnread(4));
        await linuxDoSnapshot.promise;
      });
      await waitFor(() => expect(view.getByTestId('unread-total').props.children).toBe(5));
    } finally {
      linuxDoSnapshot.resolve(linuxDoUnread(4));
      await view.unmount();
      jest.mocked(AsyncStorage.getItem).mockImplementation(async () => null);
      jest.mocked(AsyncStorage.setItem).mockImplementation(async () => undefined);
    }
  });

  it('shows a disabled-source guide without mounting a notification detail controller', async () => {
    appQueryClient.clear();
    const setOptions = jest.fn();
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
    expect(view.getByText('该内容源已停用，启用后才能查看此内容。')).toBeTruthy();
    expect(view.getByText('管理内容源')).toBeTruthy();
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
    expect(gateway.loadDetail).not.toHaveBeenCalled();
    expect(gateway.markRead).not.toHaveBeenCalled();
  });

  it('never loads or marks an old notification through a newly confirmed account', async () => {
    appQueryClient.clear();
    const loadDetail = jest.fn(async () => ({ notification, title: '消息详情', contentText: '正文' }));
    const markRead = jest.fn(async () => ({ confirmed: true }));
    const gateway = {
      listAllPage: jest.fn(),
      listPage: jest.fn(),
      loadDetail,
      markAllRead: jest.fn(),
      markRead,
      readUnreadSnapshot: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = routeRuntime(gateway);
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };

    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationDetailRoute
            navigation={navigation as never}
            route={{
              key: 'notification-detail',
              name: 'NotificationDetail',
              params: { notification, identityKey: 'nodeseek:old-account' }
            }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByText(/账号状态已变化/)).toBeTruthy());
    expect(loadDetail).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();
    expect(view.queryByText('重试')).toBeNull();
  });

  it('opens the notification topic and exact reply after detail loading fails on a native press', async () => {
    appQueryClient.clear();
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
    const gateway = {
      loadDetail: jest.fn(async () => {
        throw new Error('帖子内容未找到');
      }),
      markRead: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const view = await render(
      <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
        <NavigationContainer>
          <NotificationDetailRoute
            navigation={navigation as never}
            route={{
              key: 'notification-detail',
              name: 'NotificationDetail',
              params: { notification: item, identityKey: 'nodeseek:new-account' }
            }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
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

  it('opens a topic-only notification without inventing a reply target', async () => {
    appQueryClient.clear();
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
    const gateway = {
      loadDetail: jest.fn(async () =>
        notificationAdapters.linuxdo.loadDetail(item, { identityKey: 'linuxdo:alice', userId: 'alice' })
      ),
      markRead: jest.fn(async () => ({ confirmed: true }))
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'] as const,
      identityKeys: { linuxdo: 'linuxdo:alice' },
      identitySignature: 'linuxdo:alice'
    } as NotificationRouteRuntimeValue;
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationDetailRoute
            navigation={navigation as never}
            route={{
              key: 'notification-detail',
              name: 'NotificationDetail',
              params: { notification: item, identityKey: 'linuxdo:alice' }
            }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByText(item.preview!)).toBeTruthy());
    await fireEvent.press(view.getByText('查看相关主题'));

    expect(navigation.navigate).toHaveBeenCalledWith('Topic', {
      topic: expect.objectContaining({ source: 'linuxdo', id: '201', isSummaryPlaceholder: true }),
      location: undefined
    });
  });

  it('opens a linux.do private mention as an unverified topic summary at the notification reply', async () => {
    appQueryClient.clear();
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
    const runtime: NotificationRouteRuntimeValue = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:alice' },
      identitySignature: 'linuxdo:alice'
    };
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationDetailRoute
            navigation={navigation as never}
            route={{
              key: 'notification-detail',
              name: 'NotificationDetail',
              params: { notification: item, identityKey: 'linuxdo:alice' }
            }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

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
      appQueryClient.clear();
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
      const topic = {
        source: 'linuxdo' as const,
        id: '201',
        title: item.title,
        author: item.actor.name,
        url: item.target.type === 'topic-post' ? item.target.url : '',
        createdAt: item.createdAt || ''
      };
      const gateway = {
        loadDetail: jest.fn(async () => ({
          notification: item,
          title: item.title,
          contentText: '抽奖规则正文',
          topic
        })),
        markRead: jest.fn(async () => ({ confirmed: true }))
      } as unknown as NotificationRouteRuntimeValue['gateway'];
      const runtime = {
        ...routeRuntime(gateway),
        activeSources: ['linuxdo'] as const,
        identityKeys: { linuxdo: 'linuxdo:alice' },
        identitySignature: 'linuxdo:alice'
      } as NotificationRouteRuntimeValue;
      const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationDetailRoute
              navigation={navigation as never}
              route={{
                key: 'notification-detail',
                name: 'NotificationDetail',
                params: { notification: item, identityKey: 'linuxdo:alice' }
              }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );

      await waitFor(() => expect(view.getByText('抽奖规则正文')).toBeTruthy());
      await fireEvent.press(view.getByText('查看相关主题'));

      expect(navigation.navigate).toHaveBeenCalledWith('Topic', {
        topic: expect.objectContaining({ source: 'linuxdo', id: '201' }),
        location: postId ? { kind: 'reply', target: { commentId: 777, floor: 1 } } : { kind: 'opening' }
      });
    }
  );

  it('shows the Yaohuo system window and appends later replies in the same read-only timeline', async () => {
    appQueryClient.clear();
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
    const gateway = {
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
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['yaohuo'],
      identityKeys: { yaohuo: 'yaohuo:7' },
      identitySignature: 'yaohuo:7'
    } satisfies NotificationRouteRuntimeValue;
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationDetailRoute
            navigation={navigation as never}
            route={{
              key: 'detail',
              name: 'NotificationDetail',
              params: { notification: item, identityKey: 'yaohuo:7' }
            }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    expect(await view.findByText('相邻的回复')).toBeTruthy();
    expect(view.getByText('点中的回复')).toBeTruthy();
    expect(view.queryByLabelText('回复私信')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '加载更新消息' }));
    expect(await view.findByText('后来的回复')).toBeTruthy();
    expect(gateway.loadLaterMessages).toHaveBeenCalledWith(item, '41:0:41', 'yaohuo:7', expect.any(AbortSignal));
    expect(view.getAllByText(/(?:相邻的|点中的|后来的)回复/)).toHaveLength(3);
    expect(view.queryByRole('button', { name: '加载更新消息' })).toBeNull();
    jest.mocked(gateway.loadLaterMessages).mockResolvedValueOnce({
      messages: [
        { id: 'chat:42', author: '系统', contentText: '后来的回复', createdAt: null, mine: false },
        { id: 'chat:43', author: '系统', contentText: '刷新后的消息', createdAt: null, mine: false }
      ],
      newerCursor: null
    });
    await act(async () => {
      await appQueryClient.invalidateQueries({ queryKey: [...forumQueryKeys.notifications('yaohuo'), 'detail'] });
    });
    expect(await view.findByText('刷新后的消息')).toBeTruthy();
    expect(view.getAllByText('后来的回复')).toHaveLength(1);
    expect(view.getByText('点中的回复')).toBeTruthy();
    expect(gateway.loadLaterMessages).toHaveBeenCalledTimes(2);
  });

  it('opens the topic and exact reply from the Yaohuo notice action row', async () => {
    appQueryClient.clear();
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
    const gateway = {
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
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['yaohuo'] as const,
      identityKeys: { yaohuo: 'yaohuo:7' },
      identitySignature: 'yaohuo:7'
    } as NotificationRouteRuntimeValue;
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationDetailRoute
            navigation={navigation as never}
            route={{
              key: 'notification-detail',
              name: 'NotificationDetail',
              params: { notification: item, identityKey: 'yaohuo:7' }
            }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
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
    appQueryClient.clear();
    const item: ForumNotification = {
      ...notification,
      id: 'information:external-link',
      kind: 'system',
      unread: false
    };
    const gateway = {
      loadDetail: jest.fn(async () => ({
        notification: item,
        title: '系统消息',
        contentHtml: '<a href="https://example.com/help">查看帮助</a> <a href="mailto:support@example.com">邮件支持</a>'
      })),
      markRead: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
    const runtime = routeRuntime(gateway);
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const rejection = Promise.reject(new Error('browser unavailable'));
    void rejection.catch(() => undefined);
    const openBrowserAsync = jest.spyOn(WebBrowser, 'openBrowserAsync').mockReturnValue(rejection);
    try {
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer>
            <NotificationDetailRoute
              navigation={navigation as never}
              route={{
                key: 'notification-detail',
                name: 'NotificationDetail',
                params: { notification: item, identityKey: 'nodeseek:new-account' }
              }}
            />
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );

      await waitFor(() => expect(view.getByRole('link', { name: '查看帮助' })).toBeTruthy());
      await fireEvent.press(view.getByRole('link', { name: '查看帮助' }));
      await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('browser unavailable'));

      expect(openBrowserAsync).toHaveBeenCalledTimes(1);
      expect(runtime.notify).toHaveBeenCalledTimes(1);
      expect(gateway.loadDetail).toHaveBeenCalledTimes(1);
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
    appQueryClient.clear();
    const item: ForumNotification = {
      ...notification,
      id: 'message:external-links',
      kind: 'private-message',
      unread: false,
      target: { type: 'private-conversation', conversationId: '9' }
    };
    const gateway = {
      loadDetail: jest.fn(async () => ({
        notification: item,
        title: '私信详情',
        contentHtml: '<a href="https://example.com/original">原消息外链</a>',
        messages: [
          {
            id: 'message-1',
            author: 'Bob',
            contentHtml: '<a href="https://example.com/bubble">气泡外链</a>',
            mine: false
          }
        ],
        reply: { format: 'markdown' as const }
      })),
      markRead: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway'];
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
    appQueryClient.clear();
    const item: ForumNotification = {
      ...notification,
      id: 'reply:long-lookup',
      unread: false,
      target: { type: 'topic-post', topicId: '52', postId: '501', url: 'https://www.nodeseek.com/post-52-1' }
    };
    const identityKey = 'nodeseek:new-account';
    const pending = new NodeSeekNotificationSearchIncomplete(
      { topicId: '52', commentId: 501, nextPage: 8, lastPage: 12, seedPage: 1 },
      {
        source: 'nodeseek',
        id: '52',
        title: 'Topic',
        author: 'op',
        createdAt: '',
        url: 'https://www.nodeseek.com/post-52-1'
      },
      item.id,
      identityKey
    );
    const loadDetail = jest.fn<NotificationRouteRuntimeValue['gateway']['loadDetail']>(
      async (_item, _identity, _signal, _trace, scan) => {
        if (scan !== pending) throw pending;
        return { notification: item, title: 'Topic', contentText: '找到指定评论' };
      }
    );
    const runtime = routeRuntime({
      loadDetail,
      markRead: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway']);
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationDetailRoute
            navigation={navigation as never}
            route={{ key: 'stable-comment', name: 'NotificationDetail', params: { notification: item, identityKey } }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    const more = await waitFor(() => view.getByRole('button', { name: '继续查找' }));
    const queryKey = forumQueryKeys.notificationDetail({
      source: 'nodeseek',
      identityKey,
      notificationId: item.id,
      sessionEpoch: 0
    });
    await act(async () => {
      await appQueryClient.refetchQueries({ queryKey, exact: true });
    });
    expect(loadDetail).toHaveBeenCalledTimes(1);
    await fireEvent.press(more);
    await waitFor(() => expect(view.getByText('找到指定评论')).toBeTruthy());
    expect(loadDetail).toHaveBeenCalledTimes(2);
    expect(runtime.reconcileAccountStatus).not.toHaveBeenCalled();
  });

  it('drops the pending NodeSeek scan when the notification detail changes', async () => {
    appQueryClient.clear();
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
      {
        source: 'nodeseek',
        id: '52',
        title: 'Topic',
        author: 'op',
        createdAt: '',
        url: 'https://www.nodeseek.com/post-52-1'
      },
      item.id,
      identityKey
    );
    const loadDetail = jest.fn<NotificationRouteRuntimeValue['gateway']['loadDetail']>(async (current) => {
      if (current.id === item.id) throw pending;
      return { notification: current, title: '通知', contentText: '另一个通知' };
    });
    const runtime = routeRuntime({
      loadDetail,
      markRead: jest.fn()
    } as unknown as NotificationRouteRuntimeValue['gateway']);
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
    const tree = (current: ForumNotification) => (
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <NotificationDetailRoute
            navigation={navigation as never}
            route={{
              key: 'changing-detail',
              name: 'NotificationDetail',
              params: { notification: current, identityKey }
            }}
          />
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );
    const view = await render(tree(item), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(view.getByRole('button', { name: '继续查找' })).toBeTruthy());
    await view.rerender(tree(other));
    await waitFor(() => expect(view.getByText('另一个通知')).toBeTruthy());
    await view.rerender(tree(item));
    await waitFor(() => expect(loadDetail.mock.calls.filter(([selected]) => selected.id === item.id)).toHaveLength(2));
    expect(loadDetail.mock.calls.every((call) => call[4] === undefined)).toBe(true);
  });

  it('cancels an in-flight read write when the confirmed account changes', async () => {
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
    const navigation = { navigate: jest.fn(), setParams: jest.fn(), isFocused: () => true };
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
