import { unexpectedFetch } from '../../helpers/unexpectedFetch';
import { bridge, readyEditor, answerEditorSnapshot, pressTogether } from '../topic/composerEvents';
import { nonEmptyRichSnapshot } from '../topic/replySnapshot';
import { composerHostMessages } from '../composerHostMessages';
import {
  renderWithQuery,
  renderNotificationDetail,
  authorizedNotificationGateway,
  notificationGateway,
  mockDetailNavigationProps,
  mockGetDocumentAsync,
  newAccountListKey,
  notification,
  notificationDetailTree,
  detailNavigation,
  type FocusTestStackParamList,
  focusedDetailTree,
  linuxDoDetailTree,
  routeRuntime
} from './notificationRouteFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { createNavigationContainerRef } from '@react-navigation/native';
import { focusManager } from '@tanstack/react-query';
import { AppDialog } from '@/ui/controls/appDialog';
import type { ForumNotification } from '@/domain/notifications/models';
import { type NotificationRouteRuntimeValue } from '@/features/notifications/NotificationRouteRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { linuxDoPrivateConversationTarget } from '../../../src/forum/forumReplySubmission';
import { createUploadReceiptAttempt } from '../../../src/forum/forumReplyUpload';
import { forumWrites } from '../../../src/forum/forumWrites';
import { prepareRequestToSend, RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { MessageSubmissionFixture } from '../composerMessageFixture';
import { COMPOSER_DRAFT, createComposerTransport } from '../composerSubmissionFixture';
import { pressLabels, act, fireEvent, render, waitFor } from '../render';
import { actAndWait } from '../../helpers/actAndWait';
import { expectCalledOnce, expectNoCalls } from '../checks';

// The native keyboard has released the window before the picker opens.
jest.mock('@/ui/hooks/useKeyboardHandoff', () => {
  const settled = async () => undefined;
  return { useKeyboardHandoff: () => settled };
});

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

function yaohuoPrivateMessage(id: string, actor = { name: '其实我很酷', id: '33126' }): ForumNotification {
  return {
    source: 'yaohuo',
    id,
    kind: 'private-message',
    actor,
    title: '私信',
    createdAt: null,
    unread: false,
    target: {
      type: 'message-detail',
      messageId: id,
      url: `https://www.yaohuo.me/bbs/messagelist_view.aspx?types=0&id=${id}&page=1`
    }
  };
}

function pickedImage(name: string, mimeType = 'image/png') {
  return {
    canceled: false as const,
    assets: [{ uri: `file:///${name}`, name, mimeType, size: 512, lastModified: 0 }]
  };
}

function conversationGateway(
  item: ForumNotification,
  overrides: Partial<NotificationGateway> & {
    maxLength?: number;
    replyFormat?: 'markdown' | 'plain-text';
    title?: string;
  } = {}
): NotificationGateway {
  const { maxLength, replyFormat = 'markdown', title = '私信详情', ...gatewayOverrides } = overrides;
  return notificationGateway({
    loadDetail: jest.fn(async (target: ForumNotification = item) => ({
      notification: target,
      title,
      messages: [],
      reply: { format: replyFormat, ...(maxLength !== undefined ? { maxLength } : {}) }
    })),
    ...gatewayOverrides
  });
}

function privateDetail(notification: ForumNotification, title = '私信详情') {
  return jest.fn(async () => ({ notification, title, messages: [], reply: { format: 'markdown' as const } }));
}

function createLinuxDoTestGateway(
  item: ForumNotification,
  fetcher: Fetcher,
  options: {
    identityKey?: string;
    loadDetail?: typeof notificationAdapters.linuxdo.loadDetail;
    sourceAllowed?: (source: 'linuxdo' | 'nodeseek' | 'yaohuo') => boolean;
    title?: string;
    userAgent?: string;
    userId?: string;
  } = {}
) {
  const {
    identityKey = 'linuxdo:7',
    sourceAllowed = () => true,
    title = '私信详情',
    userAgent,
    userId = '7',
    loadDetail = privateDetail(item, title)
  } = options;
  const gateway = authorizedNotificationGateway({
    adapters: { ...notificationAdapters, linuxdo: { ...notificationAdapters.linuxdo, loadDetail } },
    sourceAllowed,
    readAccess: () => ({ identityKey, userId, ...(userAgent ? { userAgent } : {}), fetcher })
  });
  return { gateway, loadDetail };
}

function sourceRouteRuntime(
  gateway: NotificationGateway,
  source: 'linuxdo' | 'nodeseek' | 'yaohuo',
  identityKey: string,
  overrides: Partial<Omit<NotificationRouteRuntimeValue, 'composer'>> & {
    composer?: Partial<NotificationRouteRuntimeValue['composer']>;
    writableSession?: boolean;
  } = {}
): NotificationRouteRuntimeValue {
  const base = routeRuntime(gateway);
  const { composer, writableSession, ...rest } = overrides;
  return {
    ...base,
    activeSources: [source],
    ...(source === 'yaohuo' ? { visibleNotificationSources: ['yaohuo'] } : {}),
    identityKeys: { [source]: identityKey },
    identitySignature: identityKey,
    ...rest,
    composer: {
      ...base.composer,
      ...(writableSession
        ? { ensureWritableSession: jest.fn(async () => ({ source, identityKey, sessionEpoch: 0 })) }
        : {}),
      ...composer
    }
  };
}

async function renderFocusDetailRoute(
  runtime: NotificationRouteRuntimeValue,
  item: ForumNotification,
  identityKey: string
) {
  const navigation = createNavigationContainerRef<FocusTestStackParamList>();
  const view = await renderWithQuery(focusedDetailTree(runtime, item, navigation, identityKey));
  return { navigation, view };
}

type View = Awaited<ReturnType<typeof render>>;

function replyDraft(view: View) {
  return view.getByLabelText('私信回复内容').props.value;
}

async function openReplyEditor(view: View, buttonLabel: '发私信' | '回复私信', draft?: string) {
  await fireEvent.press(await view.findByLabelText(buttonLabel));
  const nativeInput = view.queryByLabelText('私信回复内容');
  if (nativeInput) {
    if (draft !== undefined) await fireEvent.changeText(nativeInput, draft);
    return;
  }
  await readyEditor(view);
  if (draft !== undefined) await bridge(view, 'SNAPSHOT', { snapshot: nonEmptyRichSnapshot(1, draft) });
}

async function sendMessage(view: View, markdown: string, revision = 1) {
  await fireEvent.press(view.getByLabelText('发送回复'));
  await answerEditorSnapshot(view, markdown, revision);
}

function editorEmoji(view: View) {
  return composerHostMessages(view)
    .flatMap((message) =>
      'payload' in message && 'discourseEmoji' in message.payload ? [message.payload.discourseEmoji] : []
    )
    .at(-1);
}

async function startImageUpload(view: View, uploadId: string) {
  await bridge(view, 'REQUEST_HOST_ACTION', { requestId: uploadId, action: 'upload-image', data: { uploadId } });
  await waitFor(() =>
    expect(composerHostMessages(view)).toContainEqual({
      type: 'COMMAND',
      payload: expect.objectContaining({ name: 'begin-image-upload', uploadId })
    })
  );
  await bridge(view, 'UPLOAD_COMMAND_RESULT', { command: 'begin-image-upload', uploadId, accepted: true });
}

async function acceptImage(view: View, uploadId: string, markdown: string) {
  await waitFor(() =>
    expect(composerHostMessages(view)).toContainEqual({
      type: 'COMMAND',
      payload: expect.objectContaining({ name: 'finish-image-upload', uploadId, markdown })
    })
  );
  await bridge(view, 'UPLOAD_COMMAND_RESULT', { command: 'finish-image-upload', uploadId, accepted: true });
  await bridge(view, 'SNAPSHOT', { snapshot: nonEmptyRichSnapshot(1, markdown) });
}

function replyDecision(alert: jest.SpiedFunction<typeof AppDialog.show>, count: number, text: string) {
  expect(alert).toHaveBeenCalledTimes(count);
  const onPress = alert.mock.calls[count - 1][2]?.find((button) => button.text === text)?.onPress;
  if (!onPress) throw new Error(`Missing reply decision: ${text}`);
  return onPress;
}

function renderLinuxDoPrivateReply(
  post: (signal: AbortSignal | null | undefined) => Response | Promise<Response>,
  notify = jest.fn()
) {
  focusManager.setFocused(true);
  const item = replyConversation('linuxdo', 'pm:9');
  const fetcher: Fetcher = async (url, init) => {
    const request = prepareRequestToSend(init);
    if (url === 'https://linux.do/session/csrf') return new Response('{"csrf":"fixture"}');
    if (url === 'https://linux.do/t/9.json')
      return Response.json({ id: 9, archetype: 'private_message', details: { can_create_post: true } });
    expect(url).toBe('https://linux.do/posts.json');
    expect(request?.method).toBe('POST');
    return post(request?.signal);
  };
  const { gateway } = createLinuxDoTestGateway(item, fetcher, {
    sourceAllowed: (source) => source === 'linuxdo',
    userAgent: 'fixture'
  });
  const runtime = sourceRouteRuntime(gateway, 'linuxdo', 'linuxdo:7');
  runtime.notify = notify;
  const navigation = createNavigationContainerRef<FocusTestStackParamList>();
  return renderWithQuery(linuxDoDetailTree(runtime, item, navigation));
}

async function renderYaohuoReply(
  uploadReplyImage: NotificationGateway['uploadReplyImage'],
  options?: {
    replyToConversation: NotificationGateway['replyToConversation'];
    maxLength: number;
    navigation: ReturnType<typeof detailNavigation>;
    key: string;
  }
) {
  const item = yaohuoPrivateMessage('14030449');
  const gateway = conversationGateway(item, {
    title: '私信',
    replyFormat: 'plain-text',
    replyToConversation: options?.replyToConversation ?? jest.fn<NotificationGateway['replyToConversation']>(),
    uploadReplyImage,
    maxLength: options?.maxLength
  });
  const runtime = sourceRouteRuntime(gateway, 'yaohuo', 'yaohuo:7', { writableSession: true });

  const tree = (notification: ForumNotification) =>
    notificationDetailTree(runtime, {
      notification,
      identityKey: 'yaohuo:7',
      key: options?.key ?? 'notification-detail-yaohuo',
      navigation: options?.navigation ?? detailNavigation()
    });
  return { item, tree, view: await renderWithQuery(tree(item)) };
}

describe('notification reply route', () => {
  it('retries the private-message emoji catalog in place and reuses its success across composer mounts', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const defaultOptions = appQueryClient.getDefaultOptions();
    appQueryClient.setDefaultOptions({
      ...defaultOptions,
      queries: { ...defaultOptions.queries, gcTime: 1_000 }
    });
    try {
      const privateNotification = replyConversation('linuxdo', 'message:emoji-cache');
      const gateway = conversationGateway(privateNotification, {
        title: 'linux.do 私信',
        markRead: jest.fn(async () => ({ confirmed: true }))
      });
      const getDiscourseEmojiUrls = jest
        .fn(async () => ({ heart: 'https://linux.do/network-heart.png' }))
        .mockRejectedValueOnce(new Error('temporary emoji failure'))
        .mockRejectedValueOnce(new Error('another emoji failure'));
      const runtime = sourceRouteRuntime(gateway, 'linuxdo', 'linuxdo:alice', {
        composer: { getDiscourseEmojiUrls }
      });
      const first = await renderNotificationDetail(runtime, {
        notification: privateNotification,
        identityKey: 'linuxdo:alice'
      });

      await openReplyEditor(first, '回复私信', '表情等待期间保留的草稿');
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(1);
      await act(async () => jest.advanceTimersByTimeAsync(1_000));
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(2);
      await act(async () => jest.advanceTimersByTimeAsync(2_000));
      await waitFor(() =>
        expect(editorEmoji(first)).toContainEqual({ name: 'heart', url: 'https://linux.do/network-heart.png' })
      );
      expect(mockDetailNavigationProps.replyContent).toBe('表情等待期间保留的草稿');
      expect(getDiscourseEmojiUrls).toHaveBeenCalledTimes(3);
      expect(runtime.notify).not.toHaveBeenCalled();
      await first.unmount();
      await act(async () => jest.advanceTimersByTimeAsync(31_001));

      const second = await renderNotificationDetail(runtime, {
        notification: privateNotification,
        identityKey: 'linuxdo:alice',
        key: 'notification-detail-remount'
      });

      await openReplyEditor(second, '回复私信');
      expect(editorEmoji(second)).toContainEqual({ name: 'heart', url: 'https://linux.do/network-heart.png' });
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
      const oldRead = Promise.withResolvers<Record<string, string>>();
      const currentRead = Promise.withResolvers<Record<string, string>>();
      const getDiscourseEmojiUrls = jest
        .fn<NotificationRouteRuntimeValue['composer']['getDiscourseEmojiUrls']>()
        .mockReturnValueOnce(oldRead.promise)
        .mockReturnValueOnce(currentRead.promise);
      const privateNotification = replyConversation('linuxdo', 'message:emoji-recovery');
      const gateway = authorizedNotificationGateway({
        adapters: {
          ...notificationAdapters,
          linuxdo: {
            ...notificationAdapters.linuxdo,
            loadDetail: privateDetail(privateNotification, 'linux.do 私信'),
            markRead: async () => ({ confirmed: true })
          }
        },
        readAccess: () => ({
          fetcher: unexpectedFetch,
          identityKey: 'linuxdo:alice',
          userId: 'alice',
          username: 'alice'
        })
      });
      const runtime = sourceRouteRuntime(gateway, 'linuxdo', 'linuxdo:alice', {
        composer: { getDiscourseEmojiUrls }
      });
      const { navigation, view } = await renderFocusDetailRoute(runtime, privateNotification, 'linuxdo:alice');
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
        await openReplyEditor(view, '回复私信');
        await waitFor(() =>
          expect(editorEmoji(view)).toContainEqual({ name: 'heart', url: 'https://linux.do/current-heart.png' })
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
    const privateNotification = replyConversation('linuxdo', 'message:composer-access');
    const pending = () => new Promise<never>(() => undefined);
    const loadLinuxDoPollCapabilities = jest.fn((_identityKey: string, _signal: AbortSignal) => pending());
    const loadLinuxDoTemplates = jest.fn((_identityKey: string, _signal: AbortSignal) => pending());
    const recordLinuxDoTemplateUse = jest.fn<NotificationGateway['recordLinuxDoTemplateUse']>(() => pending());
    const gateway = conversationGateway(privateNotification, {
      title: 'linux.do 私信',
      loadLinuxDoPollCapabilities,
      loadLinuxDoTemplates,
      markRead: jest.fn(async () => ({ confirmed: true })),
      recordLinuxDoTemplateUse
    });
    const runtime = sourceRouteRuntime(gateway, 'linuxdo', 'linuxdo:alice');
    const view = await renderNotificationDetail(runtime, {
      notification: privateNotification,
      identityKey: 'linuxdo:alice'
    });

    await openReplyEditor(view, '回复私信');
    await bridge(view, 'REQUEST_HOST_ACTION', { requestId: 'poll', action: 'load-linuxdo-poll-capabilities' });
    await bridge(view, 'REQUEST_HOST_ACTION', { requestId: 'templates', action: 'load-linuxdo-templates' });
    await bridge(view, 'REQUEST_HOST_ACTION', { requestId: 'use', action: 'use-linuxdo-template', data: { id: '7' } });
    await waitFor(() => {
      expect(loadLinuxDoPollCapabilities).toHaveBeenCalledWith('linuxdo:alice', expect.any(AbortSignal));
      expect(loadLinuxDoTemplates).toHaveBeenCalledWith('linuxdo:alice', expect.any(AbortSignal));
      expect(recordLinuxDoTemplateUse).toHaveBeenCalledWith(
        '7',
        expect.objectContaining({ expectedIdentityKey: 'linuxdo:alice', signal: expect.any(AbortSignal) })
      );
    });
    const signals = [
      loadLinuxDoPollCapabilities.mock.calls[0]![1],
      loadLinuxDoTemplates.mock.calls[0]![1],
      recordLinuxDoTemplateUse.mock.calls[0]![1].signal
    ];
    for (const signal of signals) expect(signal.aborted).toBe(false);
    await view.unmount();
    for (const signal of signals) expect(signal.aborted).toBe(true);
  });

  it('opens website verification for a challenged linux.do private reply and keeps its draft', async () => {
    const item = replyConversation('linuxdo', 'conversation:cf');
    const fetcher = jest.fn<Fetcher>(
      async () =>
        new Response('<title>Just a moment...</title>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' }
        })
    );
    const { gateway } = createLinuxDoTestGateway(item, fetcher);
    const openAccountSurface = jest.fn<NotificationRouteRuntimeValue['openAccountSurface']>(async () => {});
    const runtime = sourceRouteRuntime(gateway, 'linuxdo', 'linuxdo:7', { openAccountSurface });
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await renderWithQuery(linuxDoDetailTree(runtime, item, navigation));

    await openReplyEditor(view, '回复私信', '保留这段草稿');
    await sendMessage(view, '保留这段草稿');
    await waitFor(() => expect(openAccountSurface).toHaveBeenCalledTimes(1));
    expect(openAccountSurface).toHaveBeenCalledWith(
      'linuxdo',
      expect.stringContaining('Cloudflare'),
      expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
    );
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(['https://linux.do/t/9.json']);
    expect(mockDetailNavigationProps.replyContent).toBe('保留这段草稿');
    const request = openAccountSurface.mock.calls[0][2];
    if (!request || !('kind' in request) || request.kind !== 'website') throw new Error('Missing website request');
    await act(async () => navigation.navigate('Other'));
    expect(request.isCurrent()).toBe(false);
  });

  it('keeps the private draft and offers a separate opening when the reply preflight finds a public topic', async () => {
    const item = replyConversation('linuxdo', 'private-topic:9');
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
    const gateway = authorizedNotificationGateway({
      readAccess: () => ({ identityKey: 'linuxdo:7', userId: '7', fetcher })
    });
    const runtime = sourceRouteRuntime(gateway, 'linuxdo', 'linuxdo:7');
    const view = await renderWithQuery(
      linuxDoDetailTree(runtime, item, createNavigationContainerRef<FocusTestStackParamList>())
    );
    await openReplyEditor(view, '回复私信', '保留这条私信草稿');
    archetype = 'regular';
    await sendMessage(view, '保留这条私信草稿');
    await waitFor(() => expect(view.getByText('查看公开主题')).toBeTruthy());
    expect(mockDetailNavigationProps.replyContent).toBe('保留这条私信草稿');
    expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
  });

  it('opens a first conversation without writing and preserves failed or unconfirmed drafts until confirmation', async () => {
    const privateNotification = replyConversation('nodeseek', 'conversation:9');
    const replyToConversation = jest
      .fn<NotificationGateway['replyToConversation']>()
      .mockRejectedValueOnce(new Error('发送失败'))
      .mockResolvedValueOnce({ kind: 'unconfirmed', message: '原站未确认' })
      .mockResolvedValueOnce({ kind: 'confirmed' });
    const gateway = conversationGateway(privateNotification, { replyToConversation });
    const runtime = routeRuntime(gateway);
    const view = await renderNotificationDetail(runtime, {
      notification: privateNotification,
      identityKey: 'nodeseek:new-account'
    });

    await waitFor(() => expect(view.getByLabelText('发私信')).toBeTruthy());
    expect(view.getByText('暂无私信')).toBeTruthy();
    expect(view.queryByTestId('structured-composer-webview')).toBeNull();
    expect(gateway.markRead).not.toHaveBeenCalled();
    expect(gateway.listPage).not.toHaveBeenCalled();
    expect(runtime.refreshSnapshots).not.toHaveBeenCalled();
    const lists = [newAccountListKey('nodeseek'), newAccountListKey('all')];
    const unrelated = forumQueryKeys.notificationList({ source: 'yaohuo', identityKey: 'yaohuo:7', unreadOnly: false });
    for (const key of [...lists, unrelated]) appQueryClient.setQueryData(key, { pages: [], pageParams: [] });
    await openReplyEditor(view, '发私信', 'PRIVATE_DRAFT');
    const send = view.getByLabelText('发送回复');
    await pressTogether(send, send);
    await answerEditorSnapshot(view, 'PRIVATE_DRAFT');
    await waitFor(() => expect(view.getByText('发送失败')).toBeTruthy());
    expect(mockDetailNavigationProps.replyContent).toBe('PRIVATE_DRAFT');
    expect(replyToConversation).toHaveBeenCalledTimes(1);

    await sendMessage(view, 'PRIVATE_DRAFT');
    await waitFor(() => expect(view.getByText('原站未确认')).toBeTruthy());
    expect(mockDetailNavigationProps.replyContent).toBe('PRIVATE_DRAFT');
    expect(replyToConversation).toHaveBeenCalledTimes(2);
    const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
    try {
      await sendMessage(view, 'PRIVATE_DRAFT  ', 2);
      await act(replyDecision(alert, 1, '取消'));
      expect(replyToConversation).toHaveBeenCalledTimes(2);
      await sendMessage(view, 'PRIVATE_DRAFT  ', 2);
      expect(replyToConversation).toHaveBeenCalledTimes(2);
      expect(replyToConversation.mock.calls[0]).toEqual([
        privateNotification,
        'PRIVATE_DRAFT',
        {
          expectedIdentityKey: 'nodeseek:new-account',
          signal: expect.any(AbortSignal),
          dispatchState: { mayHaveSent: false },
          expectedSessionEpoch: 0
        }
      ]);
      for (const key of lists) expect(appQueryClient.getQueryState(key)?.isInvalidated).toBe(false);
      expect(gateway.loadDetail).toHaveBeenCalledTimes(1);
      await act(replyDecision(alert, 2, '仍要重发'));
      await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('回复已发送'));
      expect(view.queryByTestId('structured-composer-webview')).toBeNull();
      await fireEvent.press(view.getByLabelText('发私信'));
      expect(mockDetailNavigationProps.replyContent).toBe('');
      expect(runtime.refreshSnapshots).toHaveBeenCalledTimes(1);
      const scope = { source: 'nodeseek' as const, identityKey: 'nodeseek:new-account', sessionEpoch: 0 };
      expect(runtime.refreshSnapshots).toHaveBeenCalledWith(scope);
      await waitFor(() => expect(gateway.loadDetail).toHaveBeenCalledTimes(2));
      expect(replyToConversation).toHaveBeenCalledTimes(3);
      for (const key of lists)
        expect(appQueryClient.getQueryCache().find({ queryKey: key, stale: false })).toBeUndefined();
      expect(appQueryClient.getQueryState(unrelated)?.isInvalidated).toBe(false);
    } finally {
      alert.mockRestore();
    }
  });

  it.each([
    'unsent',
    'rejected',
    'unknown',
    'network',
    'aborted',
    'stale-access',
    'stale-rejected',
    'stale-confirmed'
  ] as const)('settles a real %s private reply without replaying a stale confirmation', async (outcome) => {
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
      if (outcome.startsWith('stale-')) {
        privateAccessAllowed = false;
        return Response.json(outcome === 'stale-access' ? {} : { success: outcome === 'stale-confirmed' });
      }
      if (outcome === 'aborted') {
        return new Promise<Response>((_resolve, reject) => {
          request?.signal?.addEventListener('abort', () => reject(new Error('response canceled')), { once: true });
        });
      }
      return new Response(JSON.stringify(outcome === 'rejected' ? { success: false, message: '发送失败' } : {}));
    };
    const loadDetail = privateDetail(privateNotification);
    const gateway = authorizedNotificationGateway({
      privateWriteAllowed: () => privateAccessAllowed,
      adapters: { ...notificationAdapters, nodeseek: { ...notificationAdapters.nodeseek, loadDetail } },
      privateAccessAllowed: () => privateAccessAllowed,
      readAccess: () => ({ identityKey: 'nodeseek:new-account', userId: 'new-account', fetcher })
    });
    const runtime = routeRuntime(gateway);
    const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
    const { navigation, view } = await renderFocusDetailRoute(runtime, privateNotification, 'nodeseek:new-account');
    try {
      await openReplyEditor(view, '发私信', '只发送一次');
      await sendMessage(view, '只发送一次');
      await waitFor(() => expect(attempts).toBe(1));
      if (outcome === 'aborted') {
        await act(async () => navigation.navigate('Other'));
        await answerEditorSnapshot(view, '只发送一次');
        await act(async () => navigation.goBack());
        await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
      }
      if (outcome === 'stale-confirmed') {
        await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('回复已发送'));
        await waitFor(() => expect(view.getByText(/登录状态|账号状态/)).toBeTruthy());
        expect(view.queryByTestId('structured-composer-webview')).toBeNull();
        expect(alert).not.toHaveBeenCalled();
        expect(sentBodies.map((body) => JSON.parse(body))).toEqual([
          { receiverUid: 9, content: '只发送一次', markdown: true }
        ]);
        return;
      }
      if (outcome === 'stale-access' || outcome === 'stale-rejected') {
        if (outcome === 'stale-rejected') {
          await view.findByText('账号状态已变化');
          expect(view.queryByText(/未确认/)).toBeNull();
        } else await view.findByText(/未确认/);
        privateAccessAllowed = true;
      }
      if (outcome === 'network') {
        await view.findByText(/发送结果未确认/);
        await fireEvent.press(view.getByLabelText('取消'));
        await answerEditorSnapshot(view, '只发送一次');
        await act(async () => navigation.resetRoot({ index: 0, routes: [{ name: 'Other' }] }));
        await waitFor(() => expect(navigation.getCurrentRoute()?.name).toBe('Other'));
        await act(async () =>
          navigation.navigate('NotificationDetail', {
            notification: privateNotification,
            identityKey: 'nodeseek:new-account'
          })
        );
        await openReplyEditor(view, '发私信', '只发送一次');
      }
      await waitFor(() => expect(view.getByLabelText('发送回复')).toBeEnabled());
      await sendMessage(view, '只发送一次');
      const uncertain = !['unsent', 'rejected', 'stale-rejected'].includes(outcome);
      if (uncertain) {
        expect(attempts).toBe(1);
        expect(alert).toHaveBeenCalledWith(
          '私信可能已发送',
          expect.any(String),
          expect.any(Array),
          expect.objectContaining({ onDismiss: expect.any(Function) })
        );
        const review = replyDecision(alert, 1, '核对会话');
        const readsBeforeReview = loadDetail.mock.calls.length;
        await act(review);
        await answerEditorSnapshot(view, '只发送一次');
        await waitFor(() => expect(loadDetail.mock.calls.length).toBeGreaterThan(readsBeforeReview));
        expect(attempts).toBe(1);
        await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
        await sendMessage(view, '只发送一次');
        const staleConfirm = replyDecision(alert, 2, '仍要重发');
        await act(async () => navigation.navigate('Other'));
        await answerEditorSnapshot(view, '只发送一次');
        await act(async () => navigation.goBack());
        await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
        await act(staleConfirm);
        expect(attempts).toBe(1);
        await sendMessage(view, '只发送一次');
        const confirm = replyDecision(alert, 3, '仍要重发');
        await act(async () => {
          confirm();
          confirm();
        });
      } else expect(alert).not.toHaveBeenCalled();
      await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('回复已发送'));
      expect(attempts).toBe(2);
      expect(sentBodies).toHaveLength(outcome === 'unsent' ? 1 : 2);
      for (const body of sentBodies) {
        expect(JSON.parse(body)).toEqual({ receiverUid: 9, content: '只发送一次', markdown: true });
      }
      expect(view.queryByTestId('structured-composer-webview')).toBeNull();
    } finally {
      alert.mockRestore();
      await view.unmount();
      focusManager.setFocused(true);
    }
  });

  it('preserves a private draft while identity is pending and clears it after a confirmed switch', async () => {
    const privateNotification = replyConversation('nodeseek', 'message:pending-draft');
    const gateway = conversationGateway(privateNotification, {
      replyToConversation: jest.fn<NotificationGateway['replyToConversation']>()
    });
    const activeRuntime = routeRuntime(gateway);
    const renderRoute = (runtime: NotificationRouteRuntimeValue) =>
      notificationDetailTree(runtime, { notification: privateNotification, identityKey: 'nodeseek:new-account' });
    const view = await renderWithQuery(renderRoute(activeRuntime));

    await openReplyEditor(view, '发私信', 'PENDING_DRAFT');

    const pendingRuntime = { ...activeRuntime, activeSources: [] } as NotificationRouteRuntimeValue;
    await act(async () => view.rerender(renderRoute(pendingRuntime)));
    expect(view.queryByTestId('structured-composer-webview')).toBeNull();

    await act(async () => view.rerender(renderRoute(activeRuntime)));
    await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
    expect(mockDetailNavigationProps.replyContent).toBe('PENDING_DRAFT');

    const switchedRuntime = {
      ...activeRuntime,
      identityKeys: { nodeseek: 'nodeseek:next-account' },
      identitySignature: 'nodeseek:next-account'
    } as NotificationRouteRuntimeValue;
    await act(async () => view.rerender(renderRoute(switchedRuntime)));
    await act(async () => view.rerender(renderRoute(activeRuntime)));
    await fireEvent.press(view.getByLabelText('发私信'));
    expect(mockDetailNavigationProps.replyContent).toBe('');
  });

  it('aborts an in-flight private reply when the detail route loses focus', async () => {
    const privateNotification = replyConversation('nodeseek', 'message:blur');
    const replyToConversation = jest.fn<NotificationGateway['replyToConversation']>(
      (_item, _content, { signal }) =>
        new Promise<never>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        )
    );
    const gateway = conversationGateway(privateNotification, { replyToConversation });
    const { navigation: navigationRef, view } = await renderFocusDetailRoute(
      routeRuntime(gateway),
      privateNotification,
      'nodeseek:new-account'
    );

    await openReplyEditor(view, '发私信', '仍在发送的草稿');
    await sendMessage(view, '仍在发送的草稿');
    await waitFor(() => expect(replyToConversation).toHaveBeenCalledTimes(1));
    const signal = replyToConversation.mock.calls[0]![2].signal;

    await act(async () => navigationRef.navigate('Other'));
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe('Other'));
    expect(signal.aborted).toBe(true);
    expect(view.queryByTestId('structured-composer-webview')).toBeNull();
  });

  it.each(['send', 'preparing', 'upload', 'new-ticket'] as const)(
    'retires the previous private reply operation on same-account reauthentication during %s',
    async (phase) => {
      mockGetDocumentAsync.mockReset().mockResolvedValue(pickedImage('reply.png'));
      const item = replyConversation('nodeseek', 'conversation:renew');
      const identityKey = 'nodeseek:new-account';
      const send = Promise.withResolvers<{ kind: 'confirmed' }>();
      const upload = Promise.withResolvers<{ markup: string }>();
      const ticket = { source: 'nodeseek' as const, identityKey, sessionEpoch: 0 };
      const session = Promise.withResolvers<typeof ticket>();
      const replyToConversation = jest.fn<NotificationGateway['replyToConversation']>(() => send.promise);
      const uploadReplyImage = jest.fn<NotificationGateway['uploadReplyImage']>(() => upload.promise);
      const runtime = routeRuntime(conversationGateway(item, { replyToConversation, uploadReplyImage }));
      runtime.composer.ensureWritableSession = jest.fn(() => session.promise);
      const tree = (epoch: number) =>
        notificationDetailTree(
          { ...runtime, sessionEpochs: { ...runtime.sessionEpochs, nodeseek: epoch } },
          { notification: item, identityKey }
        );
      const view = await renderWithQuery(tree(0));
      try {
        await openReplyEditor(view, '发私信', '保留当前草稿');
        if (phase !== 'preparing') session.resolve({ ...ticket, sessionEpoch: phase === 'new-ticket' ? 1 : 0 });
        if (phase === 'send') await sendMessage(view, '保留当前草稿');
        else await startImageUpload(view, 'renew');
        if (phase === 'send') expect(replyToConversation).toHaveBeenCalledTimes(1);
        else expect(runtime.composer.ensureWritableSession).toHaveBeenCalledTimes(1);
        if (phase === 'upload') expect(uploadReplyImage).toHaveBeenCalledTimes(1);
        if (phase !== 'new-ticket') await view.rerender(tree(1));
        await act(async () => session.resolve(ticket));
        if (phase === 'send') expect(replyToConversation.mock.calls[0]![2].signal.aborted).toBe(true);
        else if (phase === 'upload') expect(uploadReplyImage.mock.calls[0]![1].signal?.aborted).toBe(true);
        else {
          expectNoCalls({ mockGetDocumentAsync, uploadReplyImage });
        }
        await act(async () => {
          send.resolve({ kind: 'confirmed' });
          upload.resolve({ markup: 'stale' });
        });
        expect(mockDetailNavigationProps.replyBusy).toBe(false);
        expect(mockDetailNavigationProps.replyContent).toBe('保留当前草稿');
        expect(mockDetailNavigationProps.replyStatus).toBe('');
        expect(runtime.notify).not.toHaveBeenCalled();
      } finally {
        session.resolve(ticket);
        send.resolve({ kind: 'confirmed' });
        upload.resolve({ markup: 'stale' });
        await view.unmount();
        mockGetDocumentAsync.mockReset();
      }
    }
  );

  it.each(['new login', 'reopened editor'] as const)(
    'keeps the new draft and upload when the retired editor reports a change, cancellation or close after %s',
    async (change) => {
      const item = replyConversation('nodeseek', 'conversation:editor');
      const identityKey = 'nodeseek:new-account';
      const runtime = routeRuntime(conversationGateway(item));
      const ticket = Promise.withResolvers<{ source: 'nodeseek'; identityKey: string; sessionEpoch: number }>();
      runtime.composer.ensureWritableSession = () => ticket.promise;
      const tree = (epoch: number) =>
        notificationDetailTree(
          { ...runtime, sessionEpochs: { ...runtime.sessionEpochs, nodeseek: epoch } },
          { notification: item, identityKey }
        );
      const view = await renderWithQuery(tree(0));
      try {
        await openReplyEditor(view, '发私信');
        const previous = mockDetailNavigationProps;
        if (change === 'new login') {
          await view.rerender(tree(1));
          await waitFor(() => expect(mockDetailNavigationProps.detail?.reply).toBeDefined());
        } else {
          await fireEvent.press(view.getByLabelText('取消'));
          await answerEditorSnapshot(view, '', 0);
          await fireEvent.press(view.getByLabelText('发私信'));
        }
        await readyEditor(view);
        await bridge(view, 'SNAPSHOT', { snapshot: nonEmptyRichSnapshot(1, '新会话的草稿') });
        await startImageUpload(view, 'current');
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
    mockGetDocumentAsync.mockReset().mockResolvedValue({ canceled: true, assets: null });
    const original = replyConversation('nodeseek', 'conversation:9');
    const gateway = conversationGateway(original, {
      replyToConversation: jest.fn(async () => ({ kind: 'confirmed' as const }))
    });
    const runtime = routeRuntime(gateway);
    const tree = (item: ForumNotification) =>
      notificationDetailTree(runtime, { notification: item, identityKey: 'nodeseek:new-account' });
    const view = await renderWithQuery(tree(original));
    try {
      await openReplyEditor(view, '发私信', '旧消息');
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
    const view = await renderWithQuery(<MessageSubmissionFixture source="yaohuo" transport={transport} />);
    try {
      await openReplyEditor(view, '回复私信', COMPOSER_DRAFT);
      const input = view.getByLabelText('私信回复内容').props.onChangeText;
      const send = view.getByLabelText('发送回复');
      await act(async () => {
        input(COMPOSER_DRAFT + ' 最后一个字');
        await fireEvent.press(send);
      });
      await waitFor(() => expect(transport.confirmations).toBe(1));
      expect(transport.requests[0]?.body).toBe(COMPOSER_DRAFT + ' 最后一个字');
    } finally {
      await view.unmount();
      transport.dispose();
    }
  });

  it.each(['unchanged', 'changed', 'reverted'] as const)(
    'settles a Yaohuo message after a late input event (%s)',
    async (change) => {
      const transport = createComposerTransport('success', true);
      const view = await renderWithQuery(<MessageSubmissionFixture source="yaohuo" transport={transport} />);
      try {
        await openReplyEditor(view, '回复私信', COMPOSER_DRAFT);
        // A native change already queued before Send can arrive after the input is locked.
        const queuedChange = view.getByLabelText('私信回复内容').props.onChangeText;
        await fireEvent.press(view.getByLabelText('发送回复'));
        await waitFor(() => expect(transport.requests).toHaveLength(1));
        const latest = change === 'changed' ? COMPOSER_DRAFT + ' 新内容' : COMPOSER_DRAFT;
        await act(() => {
          if (change === 'reverted') queuedChange(COMPOSER_DRAFT + ' 临时改动');
          queuedChange(latest);
        });
        await act(async () => transport.release());
        await waitFor(() => expect(view.getByTestId('composer-proof-notice').props.children).toBe('回复已发送'));
        if (change !== 'unchanged') expect(replyDraft(view)).toBe(latest);
        else expect(view.queryByLabelText('私信回复内容')).toBeNull();
      } finally {
        await view.unmount();
        transport.dispose();
      }
    }
  );

  it.each([
    'foreground',
    'blur-before-session',
    'blur-before-picker',
    'background-before-picker',
    'cancel-before-session',
    'cancel-before-picker',
    'cancel'
  ] as const)('gates private-message image picking with %s ownership', async (phase) => {
    mockGetDocumentAsync.mockReset();
    const picked = pickedImage('reply.png');
    mockGetDocumentAsync.mockResolvedValueOnce(picked);
    const privateNotification = replyConversation('nodeseek', 'message:image');
    const uploadReplyImage = jest.fn<NotificationGateway['uploadReplyImage']>(async () => ({
      markup: '![reply.png](https://img.example/reply.png)'
    }));
    const replyToConversation = jest.fn<NotificationGateway['replyToConversation']>();
    const gateway = conversationGateway(privateNotification, { replyToConversation, uploadReplyImage });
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
    const view = await renderWithQuery(tree(privateNotification));

    await openReplyEditor(view, '发私信');
    if (phase === 'cancel-before-session' || phase === 'cancel-before-picker') {
      const upload = mockDetailNavigationProps.onUploadReplyImage!;
      const { pending } = await act(() => ({ pending: upload() }));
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
      expectNoCalls({ mockGetDocumentAsync, uploadReplyImage });
      return;
    }
    if (phase === 'cancel') {
      const receipt = Promise.withResolvers<{ markup: string }>();
      uploadReplyImage.mockImplementationOnce((_source, { dispatchState }) => {
        dispatchState!.mayHaveSent = true;
        return receipt.promise;
      });
      const writes = forumWrites(appQueryClient, {
        source: 'nodeseek',
        identityKey: 'nodeseek:new-account',
        sessionEpoch: 0
      });
      const attempt = () => createUploadReceiptAttempt(writes, 'pm:member:9');
      const upload = mockDetailNavigationProps.onUploadReplyImage!;
      const { pending } = await act(() => ({ pending: upload() }));
      await waitFor(() => expect(uploadReplyImage).toHaveBeenCalledTimes(1));
      await act(() => mockDetailNavigationProps.onCancelReplyUpload!());
      expect(attempt().needsReview).toBe(true);
      expect(mockDetailNavigationProps.replyUploading).toBe(true);
      await actAndWait(() => upload());
      expect(mockGetDocumentAsync).toHaveBeenCalledTimes(1);
      await act(async () => {
        receipt.resolve({ markup: 'late' });
        expect(await pending).toBeUndefined();
      });
      expect(mockDetailNavigationProps.replyUploading).toBe(false);
      expect(attempt().needsReview).toBe(true);
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
        buttons?.find((button) => button.style === 'cancel')?.onPress?.();
      });
      try {
        await view.rerender(tree({ ...privateNotification, id: 'message:latest-row' }));
        const open = await view.findByLabelText('发私信');
        await actAndWait(() => mockDetailNavigationProps.onUploadReplyImage!());
        expect(alert).not.toHaveBeenCalled();
        await fireEvent.press(open);
        await readyEditor(view);
        await startImageUpload(view, 'review');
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
        await actAndWait(() => upload());
        expect(ensureWritableSession).not.toHaveBeenCalled();
      } else {
        const { pending }: { pending: unknown } = await act(() => ({ pending: upload() }));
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
      expectNoCalls({ mockGetDocumentAsync, uploadReplyImage });
      return;
    }
    await startImageUpload(view, 'first');
    await bridge(view, 'REQUEST_HOST_ACTION', {
      requestId: 'double',
      action: 'upload-image',
      data: { uploadId: 'double' }
    });
    expect(view.queryByText('图片已插入草稿')).toBeNull();
    await acceptImage(view, 'first', '![reply.png](https://img.example/reply.png)');
    await waitFor(() => expect(view.getByText('图片已插入草稿')).toBeTruthy());

    expectCalledOnce({ ensureWritableSession, ensureNodeImageApiKey });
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
    expect(mockDetailNavigationProps.replyContent).toBe('![reply.png](https://img.example/reply.png)');
    expect(replyToConversation).not.toHaveBeenCalled();

    mockGetDocumentAsync.mockResolvedValueOnce({ canceled: true, assets: null });
    await startImageUpload(view, 'cancel');
    await waitFor(() => expect(mockGetDocumentAsync).toHaveBeenCalledTimes(2));
    expect(uploadReplyImage).toHaveBeenCalledTimes(1);
    mockGetDocumentAsync.mockResolvedValueOnce(picked);
    uploadReplyImage.mockRejectedValueOnce(
      Object.assign(new Error('图床拒绝了这把密钥'), {
        nodeImageApiKeyExpired: true,
        uploadOutcome: 'rejected'
      })
    );
    await startImageUpload(view, 'rejected');
    await waitFor(() => expect(view.getByText('图床拒绝了这把密钥')).toBeTruthy());
    expect(mockDetailNavigationProps.replyContent).toBe('![reply.png](https://img.example/reply.png)');
    expect(replyToConversation).not.toHaveBeenCalled();
  });

  it('settles a queued linux.do PM without claiming publication or leaving a retry draft (NOTIFY-02, WRITE-01)', async () => {
    const notify = jest.fn();
    const post = jest.fn(() => Response.json({ action: 'enqueued', success: true }));
    const view = await renderLinuxDoPrivateReply(post, notify);
    try {
      await openReplyEditor(view, '回复私信', '待审核私信');
      await sendMessage(view, '待审核私信');
      await waitFor(() => expect(notify).toHaveBeenCalledWith('回复已提交，正在等待审核'));
      expect(notify).not.toHaveBeenCalledWith('回复已发送');
      expect(post).toHaveBeenCalledTimes(1);
      expect(view.queryByLabelText('继续编辑私信草稿')).toBeNull();
      await fireEvent.press(view.getByLabelText('回复私信'));
      expect(mockDetailNavigationProps.replyContent).toBe('');
    } finally {
      await view.unmount();
      focusManager.setFocused(undefined);
    }
  });

  it.each([
    { status: 200, unconfirmed: true, echo: true },
    { status: 401, unconfirmed: true, echo: true },
    { status: 401, unconfirmed: false },
    { status: 404, unconfirmed: true, echo: true },
    { status: 422, unconfirmed: true, echo: true },
    { status: 422, unconfirmed: false },
    { status: 403, unconfirmed: false },
    { status: 408, unconfirmed: true },
    { status: 409, unconfirmed: true },
    { status: 503, unconfirmed: true }
  ])(
    'retries a LinuxDo private reply according to the HTTP $status receipt (unconfirmed=$unconfirmed, NOTIFY-02)',
    async ({ status, unconfirmed, echo }) => {
      let posts = 0;
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const view = await renderLinuxDoPrivateReply(() => {
        posts++;
        return posts === 1
          ? Response.json(
              { errors: ['发送请求返回异常'], ...(echo && { post: { id: 20, topic_id: 9, post_number: 2 } }) },
              { status }
            )
          : Response.json({ id: 20 });
      });
      try {
        await openReplyEditor(view, '回复私信', '待发送私信');
        await sendMessage(view, '待发送私信');
        await waitFor(() =>
          expect(view.getByText(/发送请求返回异常|登录状态暂时无法确认|未确认发送成功/)).toBeTruthy()
        );
        expect(posts).toBe(1);
        expect(mockDetailNavigationProps.replyContent).toBe('待发送私信');
        expect(Boolean(view.queryByText(/发送结果未确认|未确认发送成功/))).toBe(unconfirmed);
        await sendMessage(view, '待发送私信');
        if (unconfirmed) {
          expect(posts).toBe(1);
          expect(alert).toHaveBeenCalledWith(
            '私信可能已发送',
            expect.any(String),
            expect.any(Array),
            expect.any(Object)
          );
        } else {
          await waitFor(() => expect(posts).toBe(2));
          expect(alert).not.toHaveBeenCalled();
        }
      } finally {
        await view.unmount();
        alert.mockRestore();
        focusManager.setFocused(undefined);
      }
    }
  );

  it.each(['unchanged', 'missing', 'changed on refresh', 'changed before POST'] as const)(
    'checks the Yaohuo recipient when the inbox has no UID and the detail UID is %s (NOTIFY-02)',
    async (scenario) => {
      const item = { ...yaohuoPrivateMessage('41'), actor: { name: '张三' } };
      const recipients: (string | null)[] = [];
      let partner = scenario === 'missing' ? '' : '9';
      const fetcher: Fetcher = async (_url, init) => {
        const request = prepareRequestToSend(init);
        if (request?.method === 'POST') {
          recipients.push(new URLSearchParams(String(request.body)).get('touseridlist'));
          return new Response('OK');
        }
        return new Response(`<div class="msgview-page" data-message-id="41" data-partner-id="${partner}">
          <div class="chat-list"><div class="chat-msg chat-msg--in is-anchor" data-message-id="41" data-sender="${partner}">
            <div class="chat-bubble">会话正文${partner}</div>
          </div></div>
          <form action="/bbs/messagelist_add.aspx" method="post" class="msgview-composer">
            <input type="hidden" name="toid" value="41">
            <input type="hidden" name="touseridlist" value="${partner}">
            <textarea name="content"></textarea>
          </form>
        </div>`);
      };
      const identityKey = 'yaohuo:7';
      const gateway = authorizedNotificationGateway({ readAccess: () => ({ identityKey, userId: '7', fetcher }) });
      const runtime = sourceRouteRuntime(gateway, 'yaohuo', identityKey, { writableSession: true });
      const view = await renderNotificationDetail(runtime, { notification: item, identityKey });
      await openReplyEditor(view, '回复私信', '只发给张三');
      if (scenario === 'changed on refresh' || scenario === 'changed before POST') partner = '10';
      if (scenario === 'changed on refresh') {
        await actAndWait(() =>
          appQueryClient.invalidateQueries({
            queryKey: forumQueryKeys.notificationDetail({
              source: 'yaohuo',
              identityKey,
              notificationId: item.id,
              sessionEpoch: runtime.sessionEpochs.yaohuo
            })
          })
        );
        await view.findByText('会话正文10');
        await fireEvent.press(view.getByLabelText('发送回复'));
        await view.findByText(/无法核对当前私信会话/);
        expect(recipients).toEqual([]);
      }
      await pressLabels(view, '取消', '继续编辑私信草稿');
      expect(replyDraft(view)).toBe('只发给张三');
      await fireEvent.press(view.getByLabelText('发送回复'));
      if (scenario === 'unchanged') {
        await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('回复已发送'));
        expect(recipients).toEqual(['9']);
      } else {
        await view.findByText(scenario === 'changed before POST' ? /会话与收件箱不一致/ : /无法核对当前私信会话/);
        expect(recipients).toEqual([]);
        expect(replyDraft(view)).toBe('只发给张三');
      }
    }
  );

  it('keeps a pending Yaohuo image with its original recipient even after clearing the text (NOTIFY-02)', async () => {
    const item = { ...yaohuoPrivateMessage('41'), actor: { name: '张三' } };
    const identityKey = 'yaohuo:7';
    let recipient = '9';
    const markup = '[img]https://img.meituan.net/pm.jpg[/img]';
    mockGetDocumentAsync.mockReset().mockResolvedValueOnce(pickedImage('pm.jpg', 'image/jpeg'));
    const uploadReplyImage = jest.fn<NotificationGateway['uploadReplyImage']>().mockResolvedValue({ markup });
    const replyToConversation = jest
      .fn<NotificationGateway['replyToConversation']>()
      .mockResolvedValue({ kind: 'confirmed' });
    const gateway = notificationGateway({
      loadDetail: async () => ({
        notification: { ...item, actor: { ...item.actor, id: recipient } },
        title: '私信',
        messages: [],
        reply: { format: 'plain-text', maxLength: 2000 }
      }),
      uploadReplyImage,
      replyToConversation
    });
    const runtime = sourceRouteRuntime(gateway, 'yaohuo', identityKey, { writableSession: true });
    const view = await renderNotificationDetail(runtime, { notification: item, identityKey });
    await openReplyEditor(view, '回复私信', 'a'.repeat(1980));
    await fireEvent.press(view.getByLabelText('图片'));
    await view.findByLabelText('插入已上传图片');
    await fireEvent.changeText(view.getByLabelText('私信回复内容'), '');
    await fireEvent.press(view.getByLabelText('取消'));
    recipient = '10';
    await actAndWait(() =>
      appQueryClient.invalidateQueries({
        queryKey: forumQueryKeys.notificationDetail({
          source: 'yaohuo',
          identityKey,
          notificationId: item.id,
          sessionEpoch: runtime.sessionEpochs.yaohuo
        })
      })
    );
    await fireEvent.press(view.getByLabelText('回复私信'));
    const input = view.getByLabelText('私信回复内容');
    expect(input.props.value).toBe('');
    await fireEvent.changeText(input, '前缀后缀');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 2, end: 2 } } });
    await pressLabels(view, '插入已上传图片', '发送回复');
    await view.findByText(/无法核对当前私信会话/);
    expect(replyDraft(view)).toBe('前缀' + markup + '后缀');
    expect(mockGetDocumentAsync).toHaveBeenCalledTimes(1);
    expect(replyToConversation).not.toHaveBeenCalled();
    expect(uploadReplyImage).toHaveBeenCalledTimes(1);
  });

  it('uploads Yaohuo private-message images through gateway.uploadReplyImage and preserves draft on cancel or error', async () => {
    mockGetDocumentAsync
      .mockReset()
      .mockResolvedValueOnce(pickedImage('pm.jpg', 'image/jpeg'))
      .mockResolvedValueOnce({ canceled: true, assets: null })
      .mockResolvedValue(pickedImage('pm2.jpg', 'image/jpeg'));
    const uploadReplyImage = jest
      .fn<NotificationGateway['uploadReplyImage']>()
      .mockResolvedValueOnce({ markup: '[img]https://img.meituan.net/pm.jpg[/img]' })
      .mockRejectedValueOnce(new RequestCanceledError())
      .mockImplementationOnce(async (_source, { dispatchState }) => {
        dispatchState!.mayHaveSent = true;
        throw new Error('图床上传失败：HTTP 502');
      });
    const { item: yaohuoPm, view, tree } = await renderYaohuoReply(uploadReplyImage);
    await openReplyEditor(view, '回复私信', '看图：');
    await fireEvent(view.getByLabelText('私信回复内容'), 'selectionChange', {
      nativeEvent: { selection: { start: 3, end: 3 } }
    });
    await fireEvent.press(view.getByLabelText('图片'));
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
    expect(replyDraft(view)).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]');

    await fireEvent.press(view.getByLabelText('图片'));
    await waitFor(() => expect(mockGetDocumentAsync).toHaveBeenCalledTimes(2));
    expect(uploadReplyImage).toHaveBeenCalledTimes(1);
    expect(replyDraft(view)).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]');

    await fireEvent.press(await view.findByLabelText('图片'));
    await waitFor(() => expect(uploadReplyImage).toHaveBeenCalledTimes(2));
    const retryUpload = await view.findByLabelText('图片');
    expect(view.queryByText(/上传结果未知|上传失败/)).toBeNull();
    await fireEvent.press(retryUpload);
    expect(await view.findByText(/图床上传失败：HTTP 502/)).toBeTruthy();
    expect(view.getByText(/上传结果未知，请先核对/)).toBeTruthy();
    expect(replyDraft(view)).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]');
    const nextRow = { ...yaohuoPm, id: '14030450' };
    await view.rerender(tree(nextRow));
    await view.findByLabelText('回复私信');
    expect(view.getByText(/上传结果未知，请先核对/)).toBeTruthy();
    await view.rerender(tree({ ...nextRow, id: '14030451', actor: { name: '另一位用户', id: '123' } }));
    await view.findByLabelText('回复私信');
    expect(view.queryByText(/上传结果未知，请先核对/)).toBeNull();
  });

  it('retains Yaohuo PM uploaded image markup near the 2000-char limit without false success toast and inserts with zero re-upload after trimming', async () => {
    const mockReplyToConversation = jest.fn(async () => ({ kind: 'confirmed' as const, message: '发送信息成功！' }));
    const otherYaohuoPm = yaohuoPrivateMessage('14030450', { name: '另一位火友', id: '33127' });
    mockGetDocumentAsync.mockReset();
    const uploadReplyImage = jest.fn<NotificationGateway['uploadReplyImage']>();
    for (const name of ['pm-long.jpg', 'pm-dismiss.jpg', 'pm-submit.jpg', 'pm-switch.jpg']) {
      mockGetDocumentAsync.mockResolvedValueOnce(pickedImage(name, 'image/jpeg'));
      uploadReplyImage.mockResolvedValueOnce({ markup: `[img]https://img.meituan.net/${name}[/img]` });
    }
    const { view, tree: renderRoute } = await renderYaohuoReply(uploadReplyImage, {
      replyToConversation: mockReplyToConversation,
      maxLength: 2000,
      navigation: detailNavigation(),
      key: 'notification-detail-yaohuo-limit'
    });
    const uploadPendingImage = async () => {
      await fireEvent.press(view.getByLabelText('图片'));
      await waitFor(() => expect(view.getByLabelText('插入已上传图片')).toBeTruthy());
    };
    const nearLimit = 'a'.repeat(1980);
    await openReplyEditor(view, '回复私信', nearLimit);
    await fireEvent.press(view.getByLabelText('图片'));
    await waitFor(() => expect(view.getByText(/图片已上传.*2000 字/)).toBeTruthy());
    expect(view.queryByText('图片已插入草稿')).toBeNull();
    expect(replyDraft(view)).toBe(nearLimit);
    expect(view.getByLabelText('插入已上传图片')).toBeTruthy();
    expect(uploadReplyImage).toHaveBeenCalledTimes(1);

    // Closing/collapsing and reopening the reply sheet retains pendingUploadedImage with the same conversation draft.
    await pressLabels(view, '取消', '继续编辑私信草稿');
    expect(view.getByLabelText('插入已上传图片')).toBeTruthy();
    expect(replyDraft(view)).toBe(nearLimit);

    // Trim draft and insert retained markup with zero extra upload calls.
    const input = view.getByLabelText('私信回复内容');
    await fireEvent.changeText(input, '前缀替换后缀');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 2, end: 4 } } });
    const image = view.getByLabelText('图片');
    expect(image.props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(image);
    expect(mockGetDocumentAsync).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByLabelText('插入已上传图片'));
    expect(uploadReplyImage).toHaveBeenCalledTimes(1);
    expect(replyDraft(view)).toBe('前缀[img]https://img.meituan.net/pm-long.jpg[/img]后缀');
    expect(view.queryByLabelText('插入已上传图片')).toBeNull();
    expect(view.getByText('图片已插入草稿')).toBeTruthy();

    // Explicit dismiss clears retained pending image markup.
    await fireEvent.changeText(view.getByLabelText('私信回复内容'), nearLimit);
    await uploadPendingImage();
    await fireEvent.press(view.getByLabelText('放弃图片'));
    expect(view.queryByLabelText('插入已上传图片')).toBeNull();
    expect(view.getByLabelText('图片')).toBeEnabled();

    // Submitting a reply clears retained pending image markup.
    await uploadPendingImage();
    await fireEvent.press(view.getByLabelText('发送回复'));
    await waitFor(() => expect(mockReplyToConversation).toHaveBeenCalledTimes(1));
    await fireEvent.press(view.getByLabelText('回复私信'));
    expect(view.queryByLabelText('插入已上传图片')).toBeNull();

    // Switching to another conversation clears retained pending image markup.
    await fireEvent.changeText(view.getByLabelText('私信回复内容'), nearLimit);
    await uploadPendingImage();
    await view.rerender(renderRoute(otherYaohuoPm));
    await openReplyEditor(view, '回复私信');
    expect(replyDraft(view)).toBe('');
    expect(view.queryByLabelText('插入已上传图片')).toBeNull();
  });

  it('retains an uncertain LinuxDo PM upload after rejection and removes its receipt after a confirmed retry', async () => {
    focusManager.setFocused(true);
    mockGetDocumentAsync.mockReset().mockResolvedValue(pickedImage('pm.png'));
    const item = replyConversation('linuxdo', 'pm:9');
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
    const gateway = conversationGateway(item, {
      replyToConversation: jest.fn<NotificationGateway['replyToConversation']>(),
      uploadReplyImage
    });
    const runtime = sourceRouteRuntime(gateway, 'linuxdo', 'linuxdo:7', { writableSession: true });
    const alert = jest.spyOn(AppDialog, 'show');
    for (const choice of ['retry', 'cancel', 'retry']) {
      alert.mockImplementationOnce((_title, _message, buttons) => {
        const button = buttons?.find((button) =>
          choice === 'cancel' ? button.style === 'cancel' : button.text === '已核对，重新上传'
        );
        if (!button?.onPress) throw new Error(`Missing upload choice: ${choice}`);
        button.onPress();
      });
    }
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const view = await renderWithQuery(linuxDoDetailTree(runtime, item, navigation));
    try {
      await openReplyEditor(view, '回复私信');

      await startImageUpload(view, 'lost');
      await waitFor(() => expect(mockDetailNavigationProps.replyError).toContain('linux.do 请求失败：HTTP 503'));
      expect(mockDetailNavigationProps.replyError).toContain('上传结果未知，请先核对');
      expect(uploadReplyImage).toHaveBeenCalledTimes(1);

      await startImageUpload(view, 'denied');
      await waitFor(() => expect(mockDetailNavigationProps.replyError).toContain('该文件类型不允许上传'));
      expect(mockDetailNavigationProps.replyError).toContain('上传结果未知，请先核对');
      expect(alert).toHaveBeenCalledTimes(1);
      expect(uploadReplyImage).toHaveBeenCalledTimes(2);
      const writes = forumWrites(appQueryClient, { source: 'linuxdo', identityKey: 'linuxdo:7', sessionEpoch: 0 });
      const attempt = () => createUploadReceiptAttempt(writes, linuxDoPrivateConversationTarget('9'));
      expect(attempt().needsReview).toBe(true);

      await startImageUpload(view, 'dismissed');
      await waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
      expect(uploadReplyImage).toHaveBeenCalledTimes(2);
      await startImageUpload(view, 'confirmed');
      await acceptImage(view, 'confirmed', '![image](https://linux.do/image.png)');
      expect(uploadReplyImage).toHaveBeenCalledTimes(3);
      expect(attempt().needsReview).toBe(false);
    } finally {
      await view.unmount();
      alert.mockRestore();
      focusManager.setFocused(undefined);
    }
  });
});
