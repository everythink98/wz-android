import './mockMessageReplySheet';
import {
  changeReplyDraft,
  detailFor,
  renderActions,
  mockAlertCancel,
  mockRunLinuxDoAction,
  seedAndRenderReply,
  setupTopicActions
} from '../topic/topicActionsFixture';
import { renderNotificationDetail, notification, notificationGateway, routeRuntime } from './notificationRouteFixture';
import { expect, it, jest } from '@jest/globals';
import type { ForumNotification } from '@/domain/notifications/models';
import { appQueryClient } from '@/platform/query/serverState';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { RequestCanceledError } from '@/platform/network/request';
import { act, fireEvent, waitFor } from '../render';

setupTopicActions();

it.each(['success', 'challenge'])(
  'delivers a shared poll lookup to the topic after the originating message unmounts (%s)',
  async (outcome) => {
    const identityKey = 'linuxdo:123';
    const item: ForumNotification = {
      ...notification,
      id: 'private-topic:9',
      kind: 'private-message',
      source: 'linuxdo',
      unread: false,
      target: { type: 'private-conversation', conversationId: '9' }
    };
    const pending = Promise.withResolvers<void>();
    const rules = { groups: [], canUseStaffResults: false };
    const loadLinuxDoPollCapabilities = jest.fn(async (_identity: string, signal?: AbortSignal) => {
      await pending.promise;
      if (signal?.aborted) throw new RequestCanceledError();
      if (outcome === 'challenge') throw new LinuxDoCloudflareError();
      return rules;
    });
    const runtime = routeRuntime(
      notificationGateway({
        loadDetail: async () => ({ notification: item, title: '会话', messages: [], reply: { format: 'markdown' } }),
        loadLinuxDoPollCapabilities
      })
    );
    runtime.activeSources = ['linuxdo'];
    runtime.identityKeys = { linuxdo: identityKey };
    runtime.identitySignature = identityKey;
    const view = await renderNotificationDetail(runtime, { notification: item, identityKey });
    await fireEvent.press(await view.findByLabelText('回复私信'));
    await fireEvent.press(view.getByLabelText('测试加载投票能力'));
    await waitFor(() => expect(loadLinuxDoPollCapabilities).toHaveBeenCalledTimes(1));

    const fetcher = jest.fn<typeof fetch>();
    const showLinuxDoVerification = jest.fn();
    const hook = await renderActions({ topicDetail: detailFor('linuxdo'), fetcher, showLinuxDoVerification });
    const result = hook.result.current.actions.linuxDoEditor.onLoadLinuxDoPollCapabilities();
    const received =
      outcome === 'challenge'
        ? expect(result).rejects.toBeInstanceOf(LinuxDoCloudflareError)
        : expect(result).resolves.toEqual(rules);
    await view.unmount();
    pending.resolve();
    await received;
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(outcome === 'challenge' ? 1 : 0);
    expect(runtime.openAccountSurface).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  }
);

it('sends one linux.do PM across the message and topic entries, even after clearing reads', async () => {
  const scope = { identityKey: 'linuxdo:123', sessionEpoch: 0 };
  const body = '同一私信会话的回复';
  const item: ForumNotification = {
    ...notification,
    id: 'private-topic:42',
    kind: 'private-message',
    source: 'linuxdo',
    unread: false,
    target: { type: 'private-conversation', conversationId: '42' }
  };
  const response = Promise.withResolvers<{ kind: 'unconfirmed'; message: string }>();
  const replyToConversation = jest.fn<ReturnType<typeof notificationGateway>['replyToConversation']>(
    () => response.promise
  );
  const runtime = routeRuntime(
    notificationGateway({
      loadDetail: async () => ({ notification: item, title: '会话', messages: [], reply: { format: 'markdown' } }),
      replyToConversation
    })
  );
  runtime.activeSources = ['linuxdo'];
  runtime.identityKeys = { linuxdo: scope.identityKey };
  runtime.identitySignature = scope.identityKey;
  runtime.composer.ensureWritableSession = async () => ({ source: 'linuxdo', ...scope });
  const view = await renderNotificationDetail(runtime, { notification: item, identityKey: scope.identityKey });
  await fireEvent.press(await view.findByLabelText('回复私信'));
  await fireEvent.changeText(view.getByLabelText('私信回复内容'), body);
  await fireEvent.press(view.getByLabelText('测试发送私信'));
  await waitFor(() =>
    expect(replyToConversation).toHaveBeenCalledWith(expect.objectContaining({ target: item.target }), body, {
      expectedIdentityKey: scope.identityKey,
      signal: expect.any(AbortSignal),
      dispatchState: expect.any(Object),
      expectedSessionEpoch: scope.sessionEpoch
    })
  );

  await act(() => appQueryClient.clear());
  const topicDetail = detailFor('linuxdo', { canCreatePost: true, isPrivateMessage: true, privateMessageScope: scope });
  const fetcher = jest.fn<typeof fetch>();
  const { hook } = await seedAndRenderReply({ topicDetail, fetcher });
  const alert = mockAlertCancel();
  await changeReplyDraft(hook, body);
  await act(() => hook.result.current.actions.submitReply());
  expect(alert).not.toHaveBeenCalled();
  expect(hook.result.current.topicSession.state.replyContent).toBe(body);
  expect(fetcher).not.toHaveBeenCalled();
  expect(mockRunLinuxDoAction).not.toHaveBeenCalled();

  await act(async () => response.resolve({ kind: 'unconfirmed', message: '原站未确认发送成功，请刷新会话后确认。' }));
  await view.unmount();
  await act(() => hook.result.current.actions.submitReply());
  expect(alert).toHaveBeenCalledWith('上次回复可能已发送', expect.any(String), expect.any(Array), expect.anything());
  expect(replyToConversation).toHaveBeenCalledTimes(1);
  expect(fetcher).not.toHaveBeenCalled();
  expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
});
