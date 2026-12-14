import './mockMessageReplySheet';
import {
  mockDetailNavigationProps,
  mockGetDocumentAsync,
  notification,
  notificationDetailTree,
  detailNavigation,
  type FocusTestStackParamList,
  FocusTestStack,
  linuxDoDetailTree,
  routeRuntime
} from './notificationRouteFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { focusManager } from '@tanstack/react-query';
import { Alert } from 'react-native';
import type { ForumNotification } from '@/domain/notifications/models';
import { NotificationDetailRoute } from '@/features/notifications/NotificationDetailRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import {
  appQueryClient,
  createUploadReceiptAttempt,
  forumQueryKeys,
  forumWriteReceiptKeys,
  linuxDoPrivateConversationTarget
} from '@/platform/query/serverState';
import { prepareRequestToSend, RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { createNotificationGateway } from '@/sources/notificationGateway';
import { notificationAdapters } from '@/sources/notificationAdapters';
import * as uploadImagePreparation from '@/platform/media/prepareUploadImage';
import { MessageSubmissionFixture } from '../composerMessageFixture';
import { COMPOSER_DRAFT, createComposerTransport } from '../composerSubmissionFixture';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, fireEvent, render, waitFor } from '../render';

type NotificationGateway = NotificationRouteRuntimeValue['gateway'];

function replyConversation(source: 'linuxdo' | 'nodeseek', id: string): ForumNotification {
  return {
    ...notification,
    source,
    id,
    kind: 'private-message',
    unread: false,
    target: { type: 'private-conversation', conversationId: '9' }
  };
}

function conversationGatewayDefaults(notification: ForumNotification) {
  return {
    getCategories: jest.fn(),
    listAllPage: jest.fn(),
    listPage: jest.fn(),
    loadDetail: jest.fn(async () => ({
      notification,
      title: '私信详情',
      messages: [],
      reply: { format: 'markdown' as const }
    })),
    markAllRead: jest.fn(),
    markRead: jest.fn(),
    readUnreadSnapshot: jest.fn()
  };
}

describe('notification reply route', () => {
  it('retries the private-message emoji catalog in place and reuses its success across composer mounts', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const defaultOptions = appQueryClient.getDefaultOptions();
    appQueryClient.setDefaultOptions({
      ...defaultOptions,
      queries: { ...defaultOptions.queries, gcTime: 1_000 }
    });
    appQueryClient.clear();
    try {
      const privateNotification = replyConversation('linuxdo', 'message:emoji-cache');
      const gateway = {
        loadDetail: jest.fn(async () => ({
          notification: privateNotification,
          title: 'linux.do 私信',
          messages: [],
          reply: { format: 'markdown' as const }
        })),
        markRead: jest.fn(async () => ({ confirmed: true }))
      } as unknown as NotificationGateway;
      const getDiscourseEmojiUrls = jest
        .fn(async () => ({ heart: 'https://linux.do/network-heart.png' }))
        .mockRejectedValueOnce(new Error('temporary emoji failure'))
        .mockRejectedValueOnce(new Error('another emoji failure'));
      const runtime = {
        ...routeRuntime(gateway),
        activeSources: ['linuxdo'],
        composer: {
          ...routeRuntime(gateway).composer,
          getDiscourseEmojiUrls
        },
        identityKeys: { linuxdo: 'linuxdo:alice' },
        identitySignature: 'linuxdo:alice'
      } as NotificationRouteRuntimeValue;
      const first = await render(
        notificationDetailTree(runtime, { notification: privateNotification, identityKey: 'linuxdo:alice' }),
        { wrapper: QueryTestWrapper }
      );

      await waitFor(() => expect(first.getByLabelText('回复私信')).toBeTruthy());
      await fireEvent.press(first.getByLabelText('回复私信'));
      await fireEvent.changeText(first.getByLabelText('私信回复内容'), '表情等待期间保留的草稿');
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      await act(async () => jest.advanceTimersByTimeAsync(1_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2);
      await act(async () => jest.advanceTimersByTimeAsync(2_000));
      await waitFor(() =>
        expect(first.getByTestId('message-composer-emoji-heart').props.children).toBe(
          'https://linux.do/network-heart.png'
        )
      );
      expect(first.getByLabelText('私信回复内容').props.value).toBe('表情等待期间保留的草稿');
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(3);
      expect(runtime.notify).not.toHaveBeenCalled();
      await first.unmount();
      await act(async () => jest.advanceTimersByTimeAsync(31_001));

      const second = await render(
        notificationDetailTree(runtime, {
          notification: privateNotification,
          identityKey: 'linuxdo:alice',
          key: 'notification-detail-remount'
        }),
        { wrapper: QueryTestWrapper }
      );

      await waitFor(() => expect(second.getByLabelText('回复私信')).toBeTruthy());
      await fireEvent.press(second.getByLabelText('回复私信'));
      expect(second.getByTestId('message-composer-emoji-heart').props.children).toBe(
        'https://linux.do/network-heart.png'
      );
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(3);
      await second.unmount();
    } finally {
      appQueryClient.setDefaultOptions(defaultOptions);
      appQueryClient.removeQueries({ queryKey: forumQueryKeys.emojiUrls('linuxdo'), exact: true });
      jest.useRealTimers();
    }
  });

  it.each(['background', 'blur'] as const)(
    'cancels pending private-message emoji reads on %s and ignores their result after reopening',
    async (interruption) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      focusManager.setFocused(true);
      appQueryClient.clear();
      const oldRead = Promise.withResolvers<Record<string, string>>();
      const currentRead = Promise.withResolvers<Record<string, string>>();
      const getDiscourseEmojiUrls = jest
        .fn<NotificationRouteRuntimeValue['composer']['getDiscourseEmojiUrls']>()
        .mockReturnValueOnce(oldRead.promise)
        .mockReturnValueOnce(currentRead.promise);
      const privateNotification = replyConversation('linuxdo', 'message:emoji-recovery');
      const gateway = createNotificationGateway({
        adapters: {
          ...notificationAdapters,
          linuxdo: {
            ...notificationAdapters.linuxdo,
            loadDetail: async () => ({
              notification: privateNotification,
              title: 'linux.do 私信',
              messages: [],
              reply: { format: 'markdown' }
            }),
            markRead: async () => ({ confirmed: true })
          }
        },
        readAccess: () => ({ identityKey: 'linuxdo:alice', userId: 'alice', username: 'alice' }),
        sourceAllowed: () => true,
        privateAccessAllowed: () => true
      });
      const runtime = {
        ...routeRuntime(gateway),
        activeSources: ['linuxdo'],
        composer: { ...routeRuntime(gateway).composer, getDiscourseEmojiUrls },
        identityKeys: { linuxdo: 'linuxdo:alice' },
        identitySignature: 'linuxdo:alice'
      } satisfies NotificationRouteRuntimeValue;
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator initialRouteName="NotificationDetail">
              <FocusTestStack.Screen
                name="NotificationDetail"
                initialParams={{ notification: privateNotification, identityKey: 'linuxdo:alice' }}
              >
                {(props) => <NotificationDetailRoute navigation={props.navigation as never} route={props.route} />}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1));
        const oldSignal = getDiscourseEmojiUrls.mock.calls[0][0].signal;
        expect(oldSignal?.aborted).toBe(false);
        if (interruption === 'background') await act(async () => focusManager.setFocused(false));
        else await act(async () => navigation.navigate('Other'));
        expect(oldSignal?.aborted).toBe(true);
        await act(async () => jest.advanceTimersByTimeAsync(31_000));
        expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
        if (interruption === 'background') await act(async () => focusManager.setFocused(true));
        else await act(async () => navigation.goBack());
        await waitFor(() => expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2));
        await act(async () => oldRead.resolve({ heart: 'https://linux.do/stale-heart.png' }));
        expect(appQueryClient.getQueryData(forumQueryKeys.emojiUrls('linuxdo'))).toBeUndefined();
        await act(async () => currentRead.resolve({ heart: 'https://linux.do/current-heart.png' }));
        await fireEvent.press(view.getByLabelText('回复私信'));
        await waitFor(() =>
          expect(view.getByTestId('message-composer-emoji-heart').props.children).toBe(
            'https://linux.do/current-heart.png'
          )
        );
        await act(async () => jest.advanceTimersByTimeAsync(31_000));
        expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2);
        expect(runtime.notify).not.toHaveBeenCalled();
      } finally {
        await view.unmount();
        oldRead.resolve({});
        currentRead.resolve({});
        appQueryClient.clear();
        focusManager.setFocused(true);
        jest.useRealTimers();
      }
    }
  );

  it('binds LinuxDo composer requests to the route identity and aborts them on unmount', async () => {
    appQueryClient.clear();
    const privateNotification = replyConversation('linuxdo', 'message:composer-access');
    const pending = () => new Promise<never>(() => undefined);
    const loadLinuxDoPollCapabilities = jest.fn((_identityKey: string, _signal: AbortSignal) => pending());
    const loadLinuxDoTemplates = jest.fn((_identityKey: string, _signal: AbortSignal) => pending());
    const recordLinuxDoTemplateUse = jest.fn((_id: string, _identityKey: string, _signal: AbortSignal) => pending());
    const gateway = {
      loadDetail: jest.fn(async () => ({
        notification: privateNotification,
        title: 'linux.do 私信',
        messages: [],
        reply: { format: 'markdown' as const }
      })),
      loadLinuxDoPollCapabilities,
      loadLinuxDoTemplates,
      markRead: jest.fn(async () => ({ confirmed: true })),
      recordLinuxDoTemplateUse
    } as unknown as NotificationGateway;
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:alice' },
      identitySignature: 'linuxdo:alice'
    } as NotificationRouteRuntimeValue;
    const view = await render(
      notificationDetailTree(runtime, { notification: privateNotification, identityKey: 'linuxdo:alice' }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByLabelText('回复私信')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('回复私信'));
    await fireEvent.press(view.getByLabelText('测试加载投票能力'));
    await fireEvent.press(view.getByLabelText('测试加载模板'));
    await fireEvent.press(view.getByLabelText('测试记录模板使用'));
    await waitFor(() => {
      expect(loadLinuxDoPollCapabilities).toHaveBeenCalledWith('linuxdo:alice', expect.any(AbortSignal));
      expect(loadLinuxDoTemplates).toHaveBeenCalledWith('linuxdo:alice', expect.any(AbortSignal));
      expect(recordLinuxDoTemplateUse).toHaveBeenCalledWith('7', 'linuxdo:alice', expect.any(AbortSignal));
    });
    const signals = [
      loadLinuxDoPollCapabilities.mock.calls[0]![1],
      loadLinuxDoTemplates.mock.calls[0]![1],
      recordLinuxDoTemplateUse.mock.calls[0]![2]
    ];

    await view.unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('opens website verification for a challenged linux.do private reply and keeps its draft', async () => {
    appQueryClient.clear();
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      id: 'conversation:cf',
      unread: false,
      kind: 'private-message',
      target: { type: 'private-conversation', conversationId: '9' }
    };
    const fetcher = jest.fn<Fetcher>(
      async () =>
        new Response('<title>Just a moment...</title>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const gateway = createNotificationGateway({
      adapters: {
        ...notificationAdapters,
        linuxdo: {
          ...notificationAdapters.linuxdo,
          loadDetail: async () => ({
            notification: item,
            title: '私信详情',
            messages: [],
            reply: { format: 'markdown' }
          })
        }
      },
      sourceAllowed: () => true,
      privateAccessAllowed: () => true,
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher })
    });
    const openAccountSurface = jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(async () => {});
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'] as const,
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7',
      openAccountSurface
    } as NotificationRouteRuntimeValue;
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(linuxDoDetailTree(runtime, item, navigation), { wrapper: QueryTestWrapper });

    await fireEvent.press(await view.findByLabelText('回复私信'));
    await fireEvent.changeText(view.getByLabelText('私信回复内容'), '保留这段草稿');
    await fireEvent.press(view.getByLabelText('测试发送私信'));
    await waitFor(() => expect(openAccountSurface).toHaveBeenCalledTimes(1));
    expect(openAccountSurface).toHaveBeenCalledWith(
      'linuxdo',
      expect.stringContaining('Cloudflare'),
      expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
    );
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(['https://linux.do/t/9.json']);
    expect(view.getByLabelText('私信回复内容').props.value).toBe('保留这段草稿');
    const request = openAccountSurface.mock.calls[0][2];
    if (!request || !('kind' in request) || request.kind !== 'website') throw new Error('Missing website request');
    await act(async () => navigation.navigate('Other'));
    expect(request.isCurrent()).toBe(false);
  });

  it('keeps the private draft and offers a separate opening when the reply preflight finds a public topic', async () => {
    appQueryClient.clear();
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      id: 'private-topic:9',
      unread: false,
      kind: 'private-message',
      target: { type: 'private-conversation', conversationId: '9' }
    };
    let archetype = 'private_message';
    const fetcher = jest.fn<Fetcher>(async (url) => {
      expect(new URL(url).pathname).toBe('/t/9.json');
      return Response.json({
        id: 9,
        archetype,
        title: '会话',
        slug: 'private-thread',
        created_at: '2026-10-01T00:00:00Z',
        details: { can_create_post: true },
        posts_count: 1,
        post_stream: { stream: [101], posts: [{ id: 101, post_number: 1, username: 'bob', cooked: '<p>收到</p>' }] }
      });
    });
    const gateway = createNotificationGateway({
      sourceAllowed: () => true,
      privateAccessAllowed: () => true,
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher })
    });
    const runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'] as const,
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7'
    } as NotificationRouteRuntimeValue;
    const view = await render(
      linuxDoDetailTree(runtime, item, createNavigationContainerRef<FocusTestStackParamList>()),
      {
        wrapper: QueryTestWrapper
      }
    );
    await fireEvent.press(await view.findByLabelText('回复私信'));
    await fireEvent.changeText(view.getByLabelText('私信回复内容'), '保留这条私信草稿');
    archetype = 'regular';
    await fireEvent.press(view.getByLabelText('测试发送私信'));
    await waitFor(() => expect(view.getByText('查看公开主题')).toBeTruthy());
    expect(view.getByLabelText('私信回复内容').props.value).toBe('保留这条私信草稿');
    expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
  });

  it('opens a first conversation without writing and preserves failed or unconfirmed drafts until confirmation', async () => {
    appQueryClient.clear();
    const privateNotification = replyConversation('nodeseek', 'conversation:9');
    const replyToConversation = jest
      .fn<() => Promise<{ confirmed: boolean; message?: string }>>()
      .mockRejectedValueOnce(new Error('发送失败'))
      .mockResolvedValueOnce({ confirmed: false, message: '原站未确认' })
      .mockResolvedValueOnce({ confirmed: true });
    const gateway = {
      ...conversationGatewayDefaults(privateNotification),
      replyToConversation
    } as unknown as NotificationGateway;
    const runtime = routeRuntime(gateway);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(
      notificationDetailTree(runtime, { notification: privateNotification, identityKey: 'nodeseek:new-account' }),
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
    expect(view.getByText('暂无私信')).toBeTruthy();
    expect(view.queryByLabelText('私信回复内容')).toBeNull();
    expect(gateway.markRead).not.toHaveBeenCalled();
    expect(gateway.listPage).not.toHaveBeenCalled();
    expect(runtime.refreshSnapshots).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('发私信'));
    await fireEvent.changeText(view.getByLabelText('私信回复内容'), 'PRIVATE_DRAFT');
    await act(async () => {
      const onPress = view.getByLabelText('测试发送私信').props.onPress as () => void;
      onPress();
      onPress();
      await Promise.resolve();
    });
    await waitFor(() => expect(view.getByText('发送失败')).toBeTruthy());
    expect(view.getByLabelText('私信回复内容').props.value).toBe('PRIVATE_DRAFT');
    expect(replyToConversation).toHaveBeenCalledTimes(1);

    await fireEvent.press(view.getByLabelText('测试发送私信'));
    await waitFor(() => expect(view.getByText('原站未确认')).toBeTruthy());
    expect(view.getByLabelText('私信回复内容').props.value).toBe('PRIVATE_DRAFT');
    expect(replyToConversation).toHaveBeenCalledTimes(2);
    await fireEvent.press(view.getByLabelText('从最新编辑器快照发送'));
    const cancel = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '取消');
    expect(cancel).toBeDefined();
    await act(async () => cancel?.onPress?.());
    expect(replyToConversation).toHaveBeenCalledTimes(2);
    await fireEvent.press(view.getByLabelText('从最新编辑器快照发送'));
    expect(replyToConversation).toHaveBeenCalledTimes(2);
    expect(replyToConversation.mock.calls[0]).toEqual([
      privateNotification,
      'PRIVATE_DRAFT',
      'nodeseek:new-account',
      expect.any(AbortSignal),
      { mayHaveSent: false },
      0
    ]);
    const confirmation = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '仍要重发');
    expect(confirmation).toBeDefined();
    const invalidate = jest.spyOn(appQueryClient, 'invalidateQueries');
    try {
      await act(async () => confirmation?.onPress?.());
      await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('回复已发送'));
      expect(view.queryByLabelText('私信回复内容')).toBeNull();
      await fireEvent.press(view.getByLabelText('发私信'));
      expect(view.getByLabelText('私信回复内容').props.value).toBe('');
      expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(1);
      const scope = { source: 'nodeseek' as const, identityKey: 'nodeseek:new-account', sessionEpoch: 0 };
      const listKey = [...forumQueryKeys.notifications(scope.source), 'list'];
      const aggregateKey = [...forumQueryKeys.notifications('all'), 'list'];
      expect(invalidate.mock.calls.map(([filter]) => filter?.queryKey)).toEqual([
        forumQueryKeys.notificationDetail({ ...scope, notificationId: privateNotification.id }),
        listKey,
        aggregateKey
      ]);
      const snapshot = jest.mocked(runtime.refreshSnapshots);
      expect(snapshot).toHaveBeenCalledWith(scope);
      expect(invalidate.mock.invocationCallOrder.at(-1)).toBeLessThan(snapshot.mock.invocationCallOrder[0]!);
      expect(appQueryClient.getQueryCache().findAll({ queryKey: listKey })).toHaveLength(0);
      expect(appQueryClient.getQueryCache().findAll({ queryKey: aggregateKey })).toHaveLength(0);
    } finally {
      invalidate.mockRestore();
      alert.mockRestore();
    }
  });

  it.each(['unsent', 'rejected', 'unknown', 'network', 'aborted', 'stale-access'] as const)(
    'retries a private reply safely after a real %s result without replaying a stale confirmation',
    async (outcome) => {
      appQueryClient.clear();
      focusManager.setFocused(true);
      const privateNotification = replyConversation('nodeseek', 'conversation:9');
      let attempts = 0;
      let privateAccessAllowed = true;
      const sentBodies: string[] = [];
      const fetcher: Fetcher = async (_url, init) => {
        attempts += 1;
        if (attempts === 1 && outcome === 'unsent') throw new Error('transport preparation failed');
        const request = prepareRequestToSend(init);
        sentBodies.push(String(request?.body));
        if (attempts > 1) return new Response(JSON.stringify({ success: true }));
        if (outcome === 'network') throw new Error('response lost after dispatch');
        if (outcome === 'stale-access') {
          privateAccessAllowed = false;
          return new Response(JSON.stringify({ success: true }));
        }
        if (outcome === 'aborted') {
          return new Promise<Response>((_resolve, reject) => {
            request?.signal?.addEventListener('abort', () => reject(new Error('response canceled')), { once: true });
          });
        }
        return new Response(JSON.stringify(outcome === 'rejected' ? { success: false, message: '发送失败' } : {}));
      };
      const loadDetail = jest.fn(async () => ({
        notification: privateNotification,
        title: '私信详情',
        messages: [],
        reply: { format: 'markdown' as const }
      }));
      const gateway = createNotificationGateway({
        adapters: { ...notificationAdapters, nodeseek: { ...notificationAdapters.nodeseek, loadDetail } },
        privateAccessAllowed: () => privateAccessAllowed,
        sourceAllowed: () => true,
        readAccess: () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account', fetcher })
      });
      const runtime = routeRuntime(gateway);
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator>
              <FocusTestStack.Screen
                name="NotificationDetail"
                initialParams={{ notification: privateNotification, identityKey: 'nodeseek:new-account' }}
              >
                {(props) => (
                  <NotificationDetailRoute navigation={props.navigation as never} route={props.route as never} />
                )}
              </FocusTestStack.Screen>
              <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
        await fireEvent.press(view.getByLabelText('发私信'));
        await fireEvent.changeText(view.getByLabelText('私信回复内容'), '只发送一次');
        await fireEvent.press(view.getByLabelText('测试发送私信'));
        await waitFor(() => expect(attempts).toBe(1));
        if (outcome === 'aborted') {
          await act(async () => navigation.navigate('Other'));
          await act(async () => navigation.goBack());
        }
        if (outcome === 'stale-access') {
          await waitFor(() => expect(view.getByText(/登录状态|账号状态/)).toBeTruthy());
          privateAccessAllowed = true;
        }
        if (outcome === 'network') {
          await view.findByText(/发送结果未确认/);
          await fireEvent.press(view.getByLabelText('测试关闭私信编辑'));
          await act(async () => navigation.resetRoot({ index: 0, routes: [{ name: 'Other' }] }));
          await waitFor(() => expect(navigation.getCurrentRoute()?.name).toBe('Other'));
          await act(async () =>
            navigation.navigate('NotificationDetail', {
              notification: privateNotification,
              identityKey: 'nodeseek:new-account'
            })
          );
          await fireEvent.press(await view.findByLabelText('发私信'));
          await fireEvent.changeText(view.getByLabelText('私信回复内容'), '只发送一次');
        }
        await waitFor(() => expect(view.getByLabelText('测试发送私信').props.onPress).toBeDefined());
        await fireEvent.press(view.getByLabelText('测试发送私信'));
        const uncertain = !['unsent', 'rejected'].includes(outcome);
        if (uncertain) {
          expect(attempts).toBe(1);
          expect(alert).toHaveBeenCalledWith(
            '私信可能已发送',
            expect.any(String),
            expect.any(Array),
            expect.objectContaining({ onDismiss: expect.any(Function) })
          );
          const review = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '核对会话');
          expect(review).toBeDefined();
          const readsBeforeReview = loadDetail.mock.calls.length;
          await act(async () => review?.onPress?.());
          await waitFor(() => expect(loadDetail.mock.calls.length).toBeGreaterThan(readsBeforeReview));
          expect(attempts).toBe(1);
          await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
          await fireEvent.press(view.getByLabelText('测试发送私信'));
          const staleConfirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '仍要重发');
          await act(async () => navigation.navigate('Other'));
          await act(async () => navigation.goBack());
          await act(async () => staleConfirm?.onPress?.());
          expect(attempts).toBe(1);
          await fireEvent.press(view.getByLabelText('测试发送私信'));
          const confirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '仍要重发');
          await act(async () => {
            confirm?.onPress?.();
            confirm?.onPress?.();
          });
        } else expect(alert).not.toHaveBeenCalled();
        await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('回复已发送'));
        expect(attempts).toBe(2);
        expect(sentBodies).toHaveLength(outcome === 'unsent' ? 1 : 2);
        expect(view.queryByLabelText('私信回复内容')).toBeNull();
      } finally {
        alert.mockRestore();
        await view.unmount();
        focusManager.setFocused(true);
      }
    }
  );

  it('preserves a private draft while identity is pending and clears it after a confirmed switch', async () => {
    appQueryClient.clear();
    const privateNotification = replyConversation('nodeseek', 'message:pending-draft');
    const gateway = {
      ...conversationGatewayDefaults(privateNotification),
      replyToConversation: jest.fn()
    } as unknown as NotificationGateway;
    const activeRuntime = routeRuntime(gateway);
    const renderRoute = (runtime: NotificationRouteRuntimeValue) =>
      notificationDetailTree(runtime, { notification: privateNotification, identityKey: 'nodeseek:new-account' });
    const view = await render(renderRoute(activeRuntime), { wrapper: QueryTestWrapper });

    await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('发私信'));
    await fireEvent.changeText(view.getByLabelText('私信回复内容'), 'PENDING_DRAFT');

    const pendingRuntime = { ...activeRuntime, activeSources: [] } as NotificationRouteRuntimeValue;
    await act(async () => view.rerender(renderRoute(pendingRuntime)));
    expect(view.queryByLabelText('私信回复内容')).toBeNull();

    await act(async () => view.rerender(renderRoute(activeRuntime)));
    await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
    expect(view.getByLabelText('私信回复内容').props.value).toBe('PENDING_DRAFT');

    const switchedRuntime = {
      ...activeRuntime,
      identityKeys: { nodeseek: 'nodeseek:next-account' },
      identitySignature: 'nodeseek:next-account'
    } as NotificationRouteRuntimeValue;
    await act(async () => view.rerender(renderRoute(switchedRuntime)));
    await act(async () => view.rerender(renderRoute(activeRuntime)));
    await fireEvent.press(view.getByLabelText('发私信'));
    expect(view.getByLabelText('私信回复内容').props.value).toBe('');
  });

  it('aborts an in-flight private reply when the detail route loses focus', async () => {
    appQueryClient.clear();
    const privateNotification = replyConversation('nodeseek', 'message:blur');
    const replyToConversation = jest.fn(
      (_item: ForumNotification, _content: string, _identityKey: string, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        )
    );
    const gateway = {
      ...conversationGatewayDefaults(privateNotification),
      replyToConversation
    } as unknown as NotificationGateway;
    const navigationRef = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(
      <NotificationRouteRuntimeProvider value={routeRuntime(gateway)}>
        <NavigationContainer ref={navigationRef}>
          <FocusTestStack.Navigator initialRouteName="NotificationDetail">
            <FocusTestStack.Screen
              name="NotificationDetail"
              initialParams={{ notification: privateNotification, identityKey: 'nodeseek:new-account' }}
            >
              {(props) => (
                <NotificationDetailRoute navigation={props.navigation as never} route={props.route as never} />
              )}
            </FocusTestStack.Screen>
            <FocusTestStack.Screen name="Other">{() => null}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('发私信'));
    await fireEvent.changeText(view.getByLabelText('私信回复内容'), '仍在发送的草稿');
    await fireEvent.press(view.getByLabelText('测试发送私信'));
    await waitFor(() => expect(replyToConversation).toHaveBeenCalledTimes(1));
    const signal = replyToConversation.mock.calls[0]?.[3] as AbortSignal;

    await act(async () => navigationRef.navigate('Other'));
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Other'));
    expect(signal.aborted).toBe(true);
    expect(view.queryByLabelText('私信回复内容')).toBeNull();
  });

  it.each(['send', 'preparing', 'upload', 'new-ticket'] as const)(
    'retires the previous private reply operation on same-account reauthentication during %s',
    async (phase) => {
      appQueryClient.clear();
      mockGetDocumentAsync.mockReset().mockResolvedValue({
        canceled: false,
        assets: [{ uri: 'file:///reply.png', name: 'reply.png', mimeType: 'image/png', size: 512, lastModified: 0 }]
      });
      const item = replyConversation('nodeseek', 'conversation:renew');
      const identityKey = 'nodeseek:new-account';
      const send = Promise.withResolvers<{ confirmed: boolean }>();
      const upload = Promise.withResolvers<{ markup: string }>();
      const ticket = { source: 'nodeseek' as const, identityKey, sessionEpoch: 0 };
      const session = Promise.withResolvers<typeof ticket>();
      const replyToConversation = jest.fn<NotificationGateway['replyToConversation']>(() => send.promise);
      const uploadReplyImage = jest.fn<NotificationGateway['uploadReplyImage']>(() => upload.promise);
      const runtime = routeRuntime({
        ...conversationGatewayDefaults(item),
        replyToConversation,
        uploadReplyImage
      } as unknown as NotificationGateway);
      runtime.composer.ensureWritableSession = jest.fn(() => session.promise);
      const tree = (epoch: number) =>
        notificationDetailTree(
          { ...runtime, sessionEpochs: { ...runtime.sessionEpochs, nodeseek: epoch } },
          { notification: item, identityKey }
        );
      const view = await render(tree(0), { wrapper: QueryTestWrapper });
      try {
        await fireEvent.press(await view.findByLabelText('发私信'));
        await fireEvent.changeText(view.getByLabelText('私信回复内容'), '保留当前草稿');
        if (phase !== 'preparing') session.resolve({ ...ticket, sessionEpoch: phase === 'new-ticket' ? 1 : 0 });
        await act(async () => {
          if (phase === 'send') void mockDetailNavigationProps.onSubmitReply!();
          else void mockDetailNavigationProps.onUploadReplyImage!();
        });
        if (phase === 'send') expect(replyToConversation).toHaveBeenCalledTimes(1);
        else expect(runtime.composer.ensureWritableSession).toHaveBeenCalledTimes(1);
        if (phase === 'upload') expect(uploadReplyImage).toHaveBeenCalledTimes(1);
        if (phase !== 'new-ticket') await view.rerender(tree(1));
        await act(async () => session.resolve(ticket));
        if (phase === 'send') expect(replyToConversation.mock.calls[0]![3]?.aborted).toBe(true);
        else if (phase === 'upload') expect(uploadReplyImage.mock.calls[0]![1].signal?.aborted).toBe(true);
        else {
          expect(mockGetDocumentAsync).not.toHaveBeenCalled();
          expect(uploadReplyImage).not.toHaveBeenCalled();
        }
        await act(async () => {
          send.resolve({ confirmed: true });
          upload.resolve({ markup: 'stale' });
        });
        expect(mockDetailNavigationProps.replyBusy).toBe(false);
        expect(mockDetailNavigationProps.replyContent).toBe('保留当前草稿');
        expect(mockDetailNavigationProps.replyStatus).toBe('');
        expect(runtime.notify).not.toHaveBeenCalled();
      } finally {
        session.resolve(ticket);
        send.resolve({ confirmed: true });
        upload.resolve({ markup: 'stale' });
        await view.unmount();
        mockGetDocumentAsync.mockReset();
      }
    }
  );

  it.each(['new login', 'reopened editor'] as const)(
    'keeps the new draft and upload when the retired editor reports a change, cancellation or close after %s',
    async (change) => {
      appQueryClient.clear();
      const item = replyConversation('nodeseek', 'conversation:editor');
      const identityKey = 'nodeseek:new-account';
      const runtime = routeRuntime(conversationGatewayDefaults(item) as unknown as NotificationGateway);
      const ticket = Promise.withResolvers<{ source: 'nodeseek'; identityKey: string; sessionEpoch: number }>();
      runtime.composer.ensureWritableSession = () => ticket.promise;
      const tree = (epoch: number) =>
        notificationDetailTree(
          { ...runtime, sessionEpochs: { ...runtime.sessionEpochs, nodeseek: epoch } },
          { notification: item, identityKey }
        );
      const view = await render(tree(0), { wrapper: QueryTestWrapper });
      try {
        await fireEvent.press(await view.findByLabelText('发私信'));
        const previous = mockDetailNavigationProps;
        if (change === 'new login') {
          await view.rerender(tree(1));
          await waitFor(() => expect(mockDetailNavigationProps.detail?.reply).toBeDefined());
        } else {
          await fireEvent.press(view.getByLabelText('测试关闭私信编辑'));
          await fireEvent.press(view.getByLabelText('发私信'));
        }
        await act(() => mockDetailNavigationProps.onReplyContentChange!('新会话的草稿'));
        await act(async () => {
          void mockDetailNavigationProps.onUploadReplyImage!();
        });
        expect(mockDetailNavigationProps.replyUploading).toBe(true);
        await act(async () => {
          previous.onReplyContentChange!('过期的内容');
          previous.onCancelReplyUpload!();
          previous.onReplyClose!();
        });
        expect(mockDetailNavigationProps).toMatchObject({
          replyUploading: true,
          replyContent: '新会话的草稿',
          replyVisible: true
        });
      } finally {
        await view.unmount();
        ticket.resolve({ source: 'nodeseek', identityKey, sessionEpoch: change === 'new login' ? 1 : 0 });
      }
    }
  );

  it('rejects delayed submit and image callbacks from a replaced private conversation', async () => {
    appQueryClient.clear();
    mockGetDocumentAsync.mockReset().mockResolvedValue({ canceled: true, assets: null });
    const original = replyConversation('nodeseek', 'conversation:9');
    const gateway = {
      ...conversationGatewayDefaults(original),
      replyToConversation: jest.fn(async () => ({ confirmed: true }))
    } as unknown as NotificationGateway;
    const runtime = routeRuntime(gateway);
    const tree = (item: ForumNotification) =>
      notificationDetailTree(runtime, { notification: item, identityKey: 'nodeseek:new-account' });
    const view = await render(tree(original), { wrapper: QueryTestWrapper });
    try {
      await fireEvent.press(await view.findByLabelText('发私信'));
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), '旧消息');
      const previous = mockDetailNavigationProps;
      await view.rerender(
        tree({ ...original, id: 'conversation:10', target: { type: 'private-conversation', conversationId: '10' } })
      );
      await view.findByLabelText('发私信');
      await act(async () => {
        await previous.onSubmitReply!();
        await previous.onUploadReplyImage!();
      });
      expect(gateway.replyToConversation).not.toHaveBeenCalled();
      expect(runtime.composer.ensureWritableSession).not.toHaveBeenCalled();
      expect(mockGetDocumentAsync).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      mockGetDocumentAsync.mockReset();
    }
  });

  it('sends the latest Yaohuo text when the last input and Send arrive in one render', async () => {
    const transport = createComposerTransport();
    const view = await render(<MessageSubmissionFixture source="yaohuo" transport={transport} />, {
      wrapper: QueryTestWrapper
    });
    try {
      await fireEvent.press(await view.findByLabelText('回复私信'));
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), COMPOSER_DRAFT);
      const input = view.getByLabelText('私信回复内容').props.onChangeText;
      const send = view.getByLabelText('测试发送私信').props.onPress;
      await act(() => {
        input(COMPOSER_DRAFT + ' 最后一个字');
        send();
      });
      await waitFor(() => expect(transport.confirmations).toBe(1));
      expect(transport.requests[0]?.body).toBe(COMPOSER_DRAFT + ' 最后一个字');
    } finally {
      await view.unmount();
      transport.dispose();
    }
  });

  it.each([false, true])('settles a Yaohuo message after a late input event (text changed: %s)', async (changed) => {
    const transport = createComposerTransport('success', true);
    const view = await render(<MessageSubmissionFixture source="yaohuo" transport={transport} />, {
      wrapper: QueryTestWrapper
    });
    try {
      await fireEvent.press(await view.findByLabelText('回复私信'));
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), COMPOSER_DRAFT);
      await fireEvent.press(view.getByLabelText('测试发送私信'));
      await waitFor(() => expect(transport.requests).toHaveLength(1));
      const latest = changed ? COMPOSER_DRAFT + ' 新内容' : COMPOSER_DRAFT;
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), latest);
      await act(async () => transport.release());
      await waitFor(() => expect(view.getByTestId('composer-proof-notice').props.children).toBe('回复已发送'));
      if (changed) expect(view.getByLabelText('私信回复内容').props.value).toBe(latest);
      else expect(view.queryByLabelText('私信回复内容')).toBeNull();
    } finally {
      await view.unmount();
      transport.dispose();
    }
  });

  it('lets the private-message fixture pick and mock-upload an image without sending or losing the draft on cancellation', async () => {
    appQueryClient.clear();
    mockGetDocumentAsync.mockReset();
    mockGetDocumentAsync.mockImplementationOnce(async () => {
      focusManager.setFocused(false);
      await Promise.resolve();
      focusManager.setFocused(true);
      return {
        canceled: false,
        assets: [{ uri: 'file:///reply.png', name: 'reply.png', mimeType: 'image/png', size: 512, lastModified: 0 }]
      };
    });
    const transport = createComposerTransport('success', false, 0, true);
    const prepareImage = jest
      .spyOn(uploadImagePreparation, 'prepareUploadImage')
      .mockImplementation(async (file) => ({ file: { ...file, size: 512 }, cleanup() {} }));
    const realNetwork = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('The composer fixture must not use the real network');
    });
    const view = await render(<MessageSubmissionFixture transport={transport} />, { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('发私信'));
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), COMPOSER_DRAFT);
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(mockGetDocumentAsync).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(transport.uploads).toBe(1));
      const uploadedDraft = `${COMPOSER_DRAFT}![reply.png](https://example.invalid/composer-proof.png)`;
      expect(view.getByLabelText('私信回复内容').props.value).toBe(uploadedDraft);
      expect(view.getByText('图片已插入草稿')).toBeTruthy();

      mockGetDocumentAsync.mockResolvedValueOnce({ canceled: true, assets: null });
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(mockGetDocumentAsync).toHaveBeenCalledTimes(2));
      expect(view.getByLabelText('私信回复内容').props.value).toBe(uploadedDraft);
      expect(transport.uploads).toBe(1);
      expect(transport.requests).toHaveLength(0);
      expect(transport.confirmations).toBe(0);
      expect(realNetwork).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      transport.dispose();
      prepareImage.mockRestore();
      realNetwork.mockRestore();
    }
  });

  it.each([
    'foreground',
    'blur-before-session',
    'blur-before-picker',
    'background-before-picker',
    'cancel-before-session',
    'cancel-before-picker',
    'cancel'
  ] as const)('gates private-message image picking with %s ownership', async (phase) => {
    appQueryClient.clear();
    mockGetDocumentAsync.mockReset();
    const picked = {
      canceled: false as const,
      assets: [{ uri: 'file:///reply.png', name: 'reply.png', mimeType: 'image/png', size: 512, lastModified: 0 }]
    };
    mockGetDocumentAsync.mockResolvedValueOnce(picked);
    const privateNotification = replyConversation('nodeseek', 'message:image');
    const uploadReplyImage = jest.fn<NotificationGateway['uploadReplyImage']>(async () => ({
      markup: '![reply.png](https://img.example/reply.png)'
    }));
    const replyToConversation = jest.fn();
    const gateway = {
      ...conversationGatewayDefaults(privateNotification),
      replyToConversation,
      uploadReplyImage
    } as unknown as NotificationGateway;
    const runtime = routeRuntime(gateway);
    const ticket = {
      source: 'nodeseek' as const,
      identityKey: 'nodeseek:new-account',
      sessionEpoch: runtime.sessionEpochs.nodeseek
    };
    const sessionReady = Promise.withResolvers<typeof ticket>();
    const ensureWritableSession = jest.fn(async () =>
      phase === 'cancel-before-session' ? sessionReady.promise : ticket
    );
    const keyReady = Promise.withResolvers<string>();
    let focused = true;
    const ensureNodeImageApiKey = jest.fn(async () =>
      phase === 'blur-before-picker' || phase === 'background-before-picker' || phase === 'cancel-before-picker'
        ? keyReady.promise
        : 'node-image-key'
    );
    runtime.composer = {
      ...runtime.composer,
      ensureNodeImageApiKey,
      ensureWritableSession
    };
    const tree = (item: ForumNotification) =>
      notificationDetailTree(runtime, {
        notification: item,
        identityKey: 'nodeseek:new-account',
        navigation: detailNavigation(() => focused)
      });
    const view = await render(tree(privateNotification), { wrapper: QueryTestWrapper });

    await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('发私信'));
    if (phase === 'cancel-before-session' || phase === 'cancel-before-picker') {
      const upload = mockDetailNavigationProps.onUploadReplyImage!;
      let pending: ReturnType<typeof upload>;
      await act(() => {
        pending = upload();
      });
      const precheck = phase === 'cancel-before-session' ? ensureWritableSession : ensureNodeImageApiKey;
      try {
        await waitFor(() => expect(precheck).toHaveBeenCalledTimes(1));
        expect(mockDetailNavigationProps.replyUploading).toBe(true);
        await act(() => mockDetailNavigationProps.onCancelReplyUpload!());
        expect(mockDetailNavigationProps.replyUploading).toBe(false);
      } finally {
        await act(async () => {
          sessionReady.resolve(ticket);
          keyReady.resolve('node-image-key');
          expect(await pending).toBeUndefined();
        });
      }
      expect(mockGetDocumentAsync).not.toHaveBeenCalled();
      expect(uploadReplyImage).not.toHaveBeenCalled();
      return;
    }
    if (phase === 'cancel') {
      const receipt = Promise.withResolvers<{ markup: string }>();
      uploadReplyImage.mockImplementationOnce((_source, { dispatchState }) => {
        dispatchState!.mayHaveSent = true;
        return receipt.promise;
      });
      const key = forumWriteReceiptKeys.uploadUncertain('nodeseek', {
        identityKey: 'nodeseek:new-account',
        sessionEpoch: 0,
        targetKey: 'pm:member:9'
      });
      const upload = mockDetailNavigationProps.onUploadReplyImage!;
      let pending: ReturnType<typeof upload>;
      await act(() => {
        pending = upload();
      });
      await waitFor(() => expect(uploadReplyImage).toHaveBeenCalledTimes(1));
      await act(() => mockDetailNavigationProps.onCancelReplyUpload!());
      expect(createUploadReceiptAttempt(appQueryClient, key).needsReview).toBe(true);
      expect(mockDetailNavigationProps.replyUploading).toBe(true);
      await act(async () => {
        await upload();
      });
      expect(mockGetDocumentAsync).toHaveBeenCalledTimes(1);
      await act(async () => {
        receipt.resolve({ markup: 'late' });
        expect(await pending).toBeUndefined();
      });
      expect(mockDetailNavigationProps.replyUploading).toBe(false);
      expect(createUploadReceiptAttempt(appQueryClient, key).needsReview).toBe(true);
      const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        buttons?.find((button) => button.style === 'cancel')?.onPress?.();
      });
      try {
        await view.rerender(tree({ ...privateNotification, id: 'message:latest-row' }));
        const open = await view.findByLabelText('发私信');
        await act(async () => {
          await mockDetailNavigationProps.onUploadReplyImage!();
        });
        expect(alert).not.toHaveBeenCalled();
        await fireEvent.press(open);
        await fireEvent.press(view.getByLabelText('测试上传图片'));
        expect(alert.mock.calls[0]?.[0]).toBe('核对上次上传结果');
        expect(uploadReplyImage).toHaveBeenCalledTimes(1);
      } finally {
        alert.mockRestore();
      }
      return;
    }
    if (phase !== 'foreground') {
      const upload = mockDetailNavigationProps.onUploadReplyImage!;
      if (phase === 'blur-before-session') {
        focused = false;
        await act(async () => {
          await upload();
        });
        expect(ensureWritableSession).not.toHaveBeenCalled();
      } else {
        let pending: unknown;
        await act(() => {
          pending = upload();
        });
        await waitFor(() => expect(ensureNodeImageApiKey).toHaveBeenCalledTimes(1));
        await act(async () => {
          if (phase === 'background-before-picker') {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
          } else focused = false;
          keyReady.resolve('node-image-key');
          await pending;
        });
      }
      expect(mockGetDocumentAsync).not.toHaveBeenCalled();
      expect(uploadReplyImage).not.toHaveBeenCalled();
      return;
    }
    await act(async () => {
      const onPress = view.getByLabelText('测试上传图片').props.onPress as () => void;
      onPress();
      onPress();
      await Promise.resolve();
    });
    await waitFor(() => expect(view.getByText('图片已插入草稿')).toBeTruthy());

    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
    expect(ensureNodeImageApiKey).toHaveBeenCalledTimes(1);
    expect(ensureWritableSession.mock.invocationCallOrder[0]).toBeLessThan(
      mockGetDocumentAsync.mock.invocationCallOrder[0]!
    );
    expect(ensureNodeImageApiKey.mock.invocationCallOrder[0]).toBeLessThan(
      mockGetDocumentAsync.mock.invocationCallOrder[0]!
    );
    expect(uploadReplyImage).toHaveBeenCalledTimes(1);
    expect(uploadReplyImage).toHaveBeenCalledWith(
      'nodeseek',
      expect.objectContaining({
        expectedIdentityKey: 'nodeseek:new-account',
        expectedSessionEpoch: runtime.sessionEpochs.nodeseek,
        file: expect.objectContaining({ name: 'reply.png', mimeType: 'image/png' }),
        nodeImageApiKey: 'node-image-key',
        signal: expect.any(AbortSignal)
      })
    );
    expect(view.getByLabelText('私信回复内容').props.value).toBe('![reply.png](https://img.example/reply.png)');
    expect(replyToConversation).not.toHaveBeenCalled();

    mockGetDocumentAsync.mockResolvedValueOnce({ canceled: true, assets: null });
    await fireEvent.press(view.getByLabelText('测试上传图片'));
    await waitFor(() => expect(mockGetDocumentAsync).toHaveBeenCalledTimes(2));
    expect(uploadReplyImage).toHaveBeenCalledTimes(1);
    mockGetDocumentAsync.mockResolvedValueOnce(picked);
    uploadReplyImage.mockRejectedValueOnce(
      Object.assign(new Error('图床拒绝了这把密钥'), {
        nodeImageApiKeyExpired: true,
        uploadOutcome: 'rejected'
      })
    );
    await fireEvent.press(view.getByLabelText('测试上传图片'));
    await waitFor(() => expect(view.getByText('图床拒绝了这把密钥')).toBeTruthy());
    expect(view.getByLabelText('私信回复内容').props.value).toBe('![reply.png](https://img.example/reply.png)');
    expect(replyToConversation).not.toHaveBeenCalled();
  });

  it.each([
    { status: 403, unconfirmed: false },
    { status: 408, unconfirmed: true },
    { status: 409, unconfirmed: true },
    { status: 503, unconfirmed: true }
  ])('retries a LinuxDo private reply according to the HTTP $status receipt', async ({ status, unconfirmed }) => {
    appQueryClient.clear();
    focusManager.setFocused(true);
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      id: 'pm:9',
      kind: 'private-message',
      unread: false,
      target: { type: 'private-conversation', conversationId: '9' }
    };
    let posts = 0;
    const fetcher: Fetcher = async (url, init) => {
      const request = prepareRequestToSend(init);
      if (url === 'https://linux.do/session/csrf') return new Response('{"csrf":"fixture"}');
      if (url === 'https://linux.do/t/9.json')
        return Response.json({ id: 9, archetype: 'private_message', details: { can_create_post: true } });
      expect(url).toBe('https://linux.do/posts.json');
      expect(request?.method).toBe('POST');
      posts++;
      return posts === 1 ? new Response('{"errors":["发送请求返回异常"]}', { status }) : new Response('{"id":20}');
    };
    const loadDetail = jest.fn(async () => ({
      notification: item,
      title: '私信详情',
      messages: [],
      reply: { format: 'markdown' as const }
    }));
    const gateway = createNotificationGateway({
      adapters: { ...notificationAdapters, linuxdo: { ...notificationAdapters.linuxdo, loadDetail } },
      privateAccessAllowed: () => true,
      sourceAllowed: (source) => source === 'linuxdo',
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', userAgent: 'fixture', fetcher })
    });
    const runtime: NotificationRouteRuntimeValue = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7'
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(linuxDoDetailTree(runtime, item, navigation), { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(view.getByLabelText('回复私信')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('回复私信'));
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), '待发送私信');
      await fireEvent.press(view.getByLabelText('测试发送私信'));
      await waitFor(() => expect(view.getByText(/发送请求返回异常/)).toBeTruthy());
      expect(posts).toBe(1);
      expect(Boolean(view.queryByText(/发送结果未确认/))).toBe(unconfirmed);
      await fireEvent.press(view.getByLabelText('测试发送私信'));
      if (unconfirmed) {
        expect(posts).toBe(1);
        expect(alert).toHaveBeenCalledWith('私信可能已发送', expect.any(String), expect.any(Array), expect.any(Object));
      } else {
        await waitFor(() => expect(posts).toBe(2));
        expect(alert).not.toHaveBeenCalled();
      }
    } finally {
      await view.unmount();
      alert.mockRestore();
      focusManager.setFocused(undefined);
      appQueryClient.clear();
    }
  });

  it('uploads Yaohuo private-message images through gateway.uploadReplyImage and preserves draft on cancel or error', async () => {
    appQueryClient.clear();
    mockGetDocumentAsync.mockReset();
    mockGetDocumentAsync
      .mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///pm.jpg', name: 'pm.jpg', mimeType: 'image/jpeg', size: 512, lastModified: 0 }]
      })
      .mockResolvedValueOnce({ canceled: true, assets: null })
      .mockResolvedValue({
        canceled: false,
        assets: [{ uri: 'file:///pm2.jpg', name: 'pm2.jpg', mimeType: 'image/jpeg', size: 512, lastModified: 0 }]
      });
    const yaohuoPm: ForumNotification = {
      source: 'yaohuo',
      id: '14030449',
      kind: 'private-message',
      actor: { name: '其实我很酷', id: '33126' },
      title: '私信',
      createdAt: null,
      unread: false,
      target: {
        type: 'message-detail',
        messageId: '14030449',
        url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?types=0&id=14030449&page=1'
      }
    };
    const uploadReplyImage = jest
      .fn<NotificationGateway['uploadReplyImage']>()
      .mockResolvedValueOnce({ markup: '[img]https://img.meituan.net/pm.jpg[/img]' })
      .mockRejectedValueOnce(new RequestCanceledError())
      .mockImplementationOnce(async (_source, { dispatchState }) => {
        dispatchState!.mayHaveSent = true;
        throw new Error('图床上传失败：HTTP 502');
      });
    const gateway = {
      getCategories: jest.fn(),
      listAllPage: jest.fn(),
      listPage: jest.fn(),
      loadDetail: jest.fn(async (item: ForumNotification) => ({
        notification: item,
        title: '私信',
        messages: [],
        reply: { format: 'plain-text' as const }
      })),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn(),
      replyToConversation: jest.fn(),
      uploadReplyImage
    } as unknown as NotificationGateway;
    const runtime: NotificationRouteRuntimeValue = {
      ...routeRuntime(gateway),
      activeSources: ['yaohuo'],
      enabledNotificationSources: ['yaohuo'],
      identityKeys: { yaohuo: 'yaohuo:7' },
      identitySignature: 'yaohuo:7',
      composer: {
        ...routeRuntime(gateway).composer,
        ensureWritableSession: jest.fn(async () => ({
          source: 'yaohuo' as const,
          identityKey: 'yaohuo:7',
          sessionEpoch: 0
        }))
      }
    };
    const tree = (item: ForumNotification) =>
      notificationDetailTree(runtime, {
        notification: item,
        identityKey: 'yaohuo:7',
        key: 'notification-detail-yaohuo',
        navigation: detailNavigation()
      });
    const view = await render(tree(yaohuoPm), { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(view.getByLabelText('回复私信')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('回复私信'));
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), '看图：');
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(view.getByText('图片已插入草稿')).toBeTruthy());
      expect(uploadReplyImage).toHaveBeenCalledTimes(1);
      expect(uploadReplyImage).toHaveBeenCalledWith(
        'yaohuo',
        expect.objectContaining({
          expectedIdentityKey: 'yaohuo:7',
          file: expect.objectContaining({ name: 'pm.jpg', mimeType: 'image/jpeg' }),
          signal: expect.any(AbortSignal)
        })
      );
      expect(view.getByLabelText('私信回复内容').props.value).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]');

      // Cancel picker leaves draft untouched.
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(mockGetDocumentAsync).toHaveBeenCalledTimes(2));
      expect(uploadReplyImage).toHaveBeenCalledTimes(1);
      expect(view.getByLabelText('私信回复内容').props.value).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]');

      // Upload error shows message and preserves draft untouched.
      await act(async () => {
        await mockDetailNavigationProps.onUploadReplyImage!();
      });
      expect(uploadReplyImage).toHaveBeenCalledTimes(2);
      expect(mockDetailNavigationProps.replyError).toBeFalsy();
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(mockDetailNavigationProps.replyError).toContain('图床上传失败：HTTP 502'));
      expect(mockDetailNavigationProps.replyError).toContain('上传结果未知，请先核对');
      expect(view.getByLabelText('私信回复内容').props.value).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]');
      const nextRow = { ...yaohuoPm, id: '14030450' };
      await view.rerender(tree(nextRow));
      await view.findByLabelText('回复私信');
      expect(mockDetailNavigationProps.replyError).toContain('上传结果未知，请先核对');
      await view.rerender(tree({ ...nextRow, id: '14030451', actor: { name: '另一位用户', id: '123' } }));
      await view.findByLabelText('回复私信');
      expect(mockDetailNavigationProps.replyError).toBeFalsy();
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('retains Yaohuo PM uploaded image markup near the 2000-char limit without false success toast and inserts with zero re-upload after trimming', async () => {
    appQueryClient.clear();
    mockGetDocumentAsync.mockReset();
    const mockReplyToConversation = jest.fn(async () => ({ confirmed: true, message: '发送信息成功！' }));
    mockGetDocumentAsync
      .mockResolvedValueOnce({
        canceled: false,
        assets: [
          { uri: 'file:///pm-long.jpg', name: 'pm-long.jpg', mimeType: 'image/jpeg', size: 512, lastModified: 0 }
        ]
      })
      .mockResolvedValueOnce({
        canceled: false,
        assets: [
          { uri: 'file:///pm-dismiss.jpg', name: 'pm-dismiss.jpg', mimeType: 'image/jpeg', size: 512, lastModified: 0 }
        ]
      })
      .mockResolvedValueOnce({
        canceled: false,
        assets: [
          { uri: 'file:///pm-submit.jpg', name: 'pm-submit.jpg', mimeType: 'image/jpeg', size: 512, lastModified: 0 }
        ]
      })
      .mockResolvedValueOnce({
        canceled: false,
        assets: [
          { uri: 'file:///pm-switch.jpg', name: 'pm-switch.jpg', mimeType: 'image/jpeg', size: 512, lastModified: 0 }
        ]
      });
    const yaohuoPm: ForumNotification = {
      source: 'yaohuo',
      id: '14030449',
      kind: 'private-message',
      actor: { name: '其实我很酷', id: '33126' },
      title: '私信',
      createdAt: null,
      unread: false,
      target: {
        type: 'message-detail',
        messageId: '14030449',
        url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?types=0&id=14030449&page=1'
      }
    };
    const otherYaohuoPm: ForumNotification = {
      ...yaohuoPm,
      id: '14030450',
      actor: { name: '另一位火友', id: '33127' },
      target: {
        type: 'message-detail',
        messageId: '14030450',
        url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?types=0&id=14030450&page=1'
      }
    };
    const uploadReplyImage = jest
      .fn<NotificationGateway['uploadReplyImage']>()
      .mockResolvedValueOnce({ markup: '[img]https://img.meituan.net/pm-long.jpg[/img]' })
      .mockResolvedValueOnce({ markup: '[img]https://img.meituan.net/pm-dismiss.jpg[/img]' })
      .mockResolvedValueOnce({ markup: '[img]https://img.meituan.net/pm-submit.jpg[/img]' })
      .mockResolvedValueOnce({ markup: '[img]https://img.meituan.net/pm-switch.jpg[/img]' });
    const gateway = {
      getCategories: jest.fn(),
      listAllPage: jest.fn(),
      listPage: jest.fn(),
      loadDetail: jest.fn(async (target: ForumNotification) => ({
        notification: target,
        title: '私信',
        messages: [],
        reply: { format: 'plain-text' as const, maxLength: 2000 }
      })),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn(),
      replyToConversation: mockReplyToConversation,
      uploadReplyImage
    } as unknown as NotificationGateway;
    const runtime: NotificationRouteRuntimeValue = {
      ...routeRuntime(gateway),
      activeSources: ['yaohuo'],
      enabledNotificationSources: ['yaohuo'],
      identityKeys: { yaohuo: 'yaohuo:7' },
      identitySignature: 'yaohuo:7',
      composer: {
        ...routeRuntime(gateway).composer,
        ensureWritableSession: jest.fn(async () => ({
          source: 'yaohuo' as const,
          identityKey: 'yaohuo:7',
          sessionEpoch: 0
        }))
      }
    };
    const navigation = detailNavigation();
    const renderRoute = (target: ForumNotification) =>
      notificationDetailTree(runtime, {
        notification: target,
        identityKey: 'yaohuo:7',
        key: 'notification-detail-yaohuo-limit',
        navigation
      });
    const view = await render(renderRoute(yaohuoPm), { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(view.getByLabelText('回复私信')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('回复私信'));
      const nearLimit = 'a'.repeat(1980);
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), nearLimit);
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(view.getByText(/图片已上传.*2000 字/)).toBeTruthy());
      expect(view.queryByText('图片已插入草稿')).toBeNull();
      expect(view.getByLabelText('私信回复内容').props.value).toBe(nearLimit);
      expect(view.getByTestId('stub-pending-image')).toBeTruthy();
      expect(uploadReplyImage).toHaveBeenCalledTimes(1);

      // Closing/collapsing and reopening the reply sheet retains pendingUploadedImage with the same conversation draft.
      await fireEvent.press(view.getByLabelText('测试关闭私信编辑'));
      await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
      expect(view.getByTestId('stub-pending-image')).toBeTruthy();
      expect(view.getByLabelText('私信回复内容').props.value).toBe(nearLimit);

      // Trim draft and insert retained markup with zero extra upload calls.
      const trimmed = 'a'.repeat(1900);
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), trimmed);
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      expect(uploadReplyImage).toHaveBeenCalledTimes(1);
      expect(view.getByTestId('stub-pending-image')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('插入已上传图片'));
      expect(uploadReplyImage).toHaveBeenCalledTimes(1);
      expect(view.getByLabelText('私信回复内容').props.value).toBe(
        `${trimmed}[img]https://img.meituan.net/pm-long.jpg[/img]`
      );
      expect(view.queryByTestId('stub-pending-image')).toBeNull();
      expect(view.getByText('图片已插入草稿')).toBeTruthy();

      // Explicit dismiss clears retained pending image markup.
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), nearLimit);
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(view.getByTestId('stub-pending-image')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('放弃图片'));
      expect(view.queryByTestId('stub-pending-image')).toBeNull();

      // Submitting a reply clears retained pending image markup.
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(view.getByTestId('stub-pending-image')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('测试发送私信'));
      await waitFor(() => expect(mockReplyToConversation).toHaveBeenCalledTimes(1));
      await fireEvent.press(view.getByLabelText('回复私信'));
      expect(view.queryByTestId('stub-pending-image')).toBeNull();

      // Switching to another conversation clears retained pending image markup.
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), nearLimit);
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(view.getByTestId('stub-pending-image')).toBeTruthy());
      await view.rerender(renderRoute(otherYaohuoPm));
      await waitFor(() => expect(view.queryByTestId('stub-pending-image')).toBeNull());
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('ignores onCancelReplyUpload while a private reply send is in flight', async () => {
    appQueryClient.clear();
    focusManager.setFocused(true);
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      id: 'pm:9',
      kind: 'private-message',
      unread: false,
      target: { type: 'private-conversation', conversationId: '9' }
    };
    const sendDeferred = Promise.withResolvers<Response>();
    let postSignal: AbortSignal | null | undefined;
    const fetcher: Fetcher = async (url, init) => {
      const request = prepareRequestToSend(init);
      if (url === 'https://linux.do/session/csrf') return new Response('{"csrf":"fixture"}');
      if (url === 'https://linux.do/t/9.json')
        return Response.json({ id: 9, archetype: 'private_message', details: { can_create_post: true } });
      expect(url).toBe('https://linux.do/posts.json');
      expect(request?.method).toBe('POST');
      postSignal = request?.signal;
      return sendDeferred.promise;
    };
    const loadDetail = jest.fn(async () => ({
      notification: item,
      title: '私信详情',
      messages: [],
      reply: { format: 'markdown' as const }
    }));
    const gateway = createNotificationGateway({
      adapters: { ...notificationAdapters, linuxdo: { ...notificationAdapters.linuxdo, loadDetail } },
      privateAccessAllowed: () => true,
      sourceAllowed: (source) => source === 'linuxdo',
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', userAgent: 'fixture', fetcher })
    });
    const runtime: NotificationRouteRuntimeValue = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7'
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(linuxDoDetailTree(runtime, item, navigation), { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(view.getByLabelText('回复私信')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('回复私信'));
      await fireEvent.changeText(view.getByLabelText('私信回复内容'), '正在发送的私信');
      await fireEvent.press(view.getByLabelText('测试发送私信'));
      await waitFor(() => expect(postSignal).toBeDefined());
      expect(mockDetailNavigationProps.replyBusy).toBe(true);
      expect(mockDetailNavigationProps.replyUploading).toBe(false);

      await act(async () => {
        mockDetailNavigationProps.onCancelReplyUpload?.();
      });
      expect(postSignal?.aborted).toBe(false);
      expect(mockDetailNavigationProps.replyBusy).toBe(true);

      await act(async () => {
        sendDeferred.resolve(new Response('{"id":20}'));
      });
      await waitFor(() => expect(mockDetailNavigationProps.replyBusy).toBe(false));
      expect(mockDetailNavigationProps.replyError).toBeUndefined();
    } finally {
      await view.unmount();
      focusManager.setFocused(undefined);
      appQueryClient.clear();
    }
  });

  it('retains an uncertain LinuxDo PM upload after rejection and removes its receipt after a confirmed retry', async () => {
    appQueryClient.clear();
    focusManager.setFocused(true);
    mockGetDocumentAsync.mockReset();
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///pm.png', name: 'pm.png', mimeType: 'image/png', size: 512, lastModified: 0 }]
    });
    const item: ForumNotification = {
      ...notification,
      source: 'linuxdo',
      id: 'pm:9',
      kind: 'private-message',
      unread: false,
      target: { type: 'private-conversation', conversationId: '9' }
    };
    const uploadReplyImage = jest
      .fn<NotificationGateway['uploadReplyImage']>()
      .mockImplementationOnce(async (_source, { dispatchState }) => {
        dispatchState!.mayHaveSent = true;
        throw new Error('linux.do 请求失败：HTTP 503');
      })
      .mockImplementationOnce(async (_source, { dispatchState }) => {
        dispatchState!.mayHaveSent = true;
        throw Object.assign(new Error('该文件类型不允许上传'), {
          status: 422,
          uploadOutcome: 'rejected' as const
        });
      })
      .mockResolvedValueOnce({ markup: '![image](https://linux.do/image.png)' });
    const gateway = {
      getCategories: jest.fn(),
      listAllPage: jest.fn(),
      listPage: jest.fn(),
      loadDetail: jest.fn(async () => ({
        notification: item,
        title: '私信详情',
        messages: [],
        reply: { format: 'markdown' as const }
      })),
      markAllRead: jest.fn(),
      markRead: jest.fn(),
      readUnreadSnapshot: jest.fn(),
      replyToConversation: jest.fn(),
      uploadReplyImage
    } as unknown as NotificationGateway;
    const runtime: NotificationRouteRuntimeValue = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7',
      composer: {
        ...routeRuntime(gateway).composer,
        ensureWritableSession: jest.fn(async () => ({
          source: 'linuxdo' as const,
          identityKey: 'linuxdo:7',
          sessionEpoch: 0
        }))
      }
    };
    const alert = jest
      .spyOn(Alert, 'alert')
      .mockImplementationOnce((_title, _message, buttons) => {
        buttons?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
      })
      .mockImplementationOnce((_title, _message, buttons) => {
        buttons?.find((button) => button.style === 'cancel')?.onPress?.();
      })
      .mockImplementationOnce((_title, _message, buttons) => {
        buttons?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
      });
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await render(linuxDoDetailTree(runtime, item, navigation), { wrapper: QueryTestWrapper });
    try {
      await waitFor(() => expect(view.getByLabelText('回复私信')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('回复私信'));

      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(mockDetailNavigationProps.replyError).toContain('linux.do 请求失败：HTTP 503'));
      expect(mockDetailNavigationProps.replyError).toContain('上传结果未知，请先核对');
      expect(uploadReplyImage).toHaveBeenCalledTimes(1);

      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(mockDetailNavigationProps.replyError).toContain('该文件类型不允许上传'));
      expect(mockDetailNavigationProps.replyError).toContain('上传结果未知，请先核对');
      expect(alert).toHaveBeenCalledTimes(1);
      expect(uploadReplyImage).toHaveBeenCalledTimes(2);
      const receiptKey = forumWriteReceiptKeys.uploadUncertain('linuxdo', {
        identityKey: 'linuxdo:7',
        sessionEpoch: 0,
        targetKey: linuxDoPrivateConversationTarget('9')
      });
      expect(createUploadReceiptAttempt(appQueryClient, receiptKey).needsReview).toBe(true);

      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
      expect(uploadReplyImage).toHaveBeenCalledTimes(2);
      await fireEvent.press(view.getByLabelText('测试上传图片'));
      await waitFor(() => expect(uploadReplyImage).toHaveBeenCalledTimes(3));
      expect(appQueryClient.getQueryState(receiptKey)).toBeUndefined();
    } finally {
      await view.unmount();
      alert.mockRestore();
      focusManager.setFocused(undefined);
      appQueryClient.clear();
    }
  });
});
