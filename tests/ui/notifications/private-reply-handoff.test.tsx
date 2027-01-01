import { nonEmptyRichSnapshot } from '../topic/replySnapshot';
import { bridge, readyEditor, answerEditorSnapshot } from '../topic/composerEvents';
import {
  changeReplyDraft,
  detailFor,
  renderActions,
  mockAlertCancel,
  mockRunLinuxDoAction,
  runLinuxDoActionActual,
  discourseReplyPost,
  seedAndRenderReply,
  submitReplyDraft,
  setupTopicActions
} from '../topic/topicActionsFixture';
import { renderNotificationDetail, notification, notificationGateway, routeRuntime } from './notificationRouteFixture';
import { expect, it, jest } from '@jest/globals';
import type { ForumNotification } from '@/domain/notifications/models';
import { appQueryClient } from '@/platform/query/serverState';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { prepareRequestToSend, RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { act, fireEvent, waitFor } from '../render';

setupTopicActions();

it.each(['target', 'csrf', 'dispatch', 'receipt', 'unchanged'])(
  'keeps a full-topic private reply on its original route through %s (NOTIFY-02)',
  async (phase) => {
    const route = new AbortController();
    const getReadRouteSignal = jest.fn(async () => route.signal);
    const sent: string[] = [];
    const fetcher: Fetcher = async (input, init) => {
      const path = new URL(input).pathname;
      const write = init?.method === 'POST';
      if (write && phase === 'dispatch') route.abort();
      prepareRequestToSend(init);
      sent.push(path);
      if (path === '/t/42.json') {
        if (phase === 'target') route.abort();
        return Response.json({ id: 42, archetype: 'private_message', details: { can_create_post: true } });
      }
      if ((!write && phase === 'csrf') || (write && phase === 'receipt')) route.abort();
      return Response.json(write ? discourseReplyPost : { csrf: 'fixture' });
    };
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const topicDetail = detailFor('linuxdo', {
      isPrivateMessage: true,
      privateMessageScope: { identityKey: 'linuxdo:123', sessionEpoch: 0 }
    });
    const { hook } = await seedAndRenderReply({ topicDetail, fetcher, getReadRouteSignal });
    const body = '私信草稿';
    await submitReplyDraft(hook, await changeReplyDraft(hook, body));
    const delivered = phase === 'receipt' || phase === 'unchanged';
    expect(getReadRouteSignal).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(
      ['/t/42.json', '/session/csrf', '/posts.json'].slice(0, delivered ? 3 : phase === 'target' ? 1 : 2)
    );
    expect(hook.result.current.topicSession.state.replyContent).toBe(delivered ? '' : body);
  }
);

async function openPrivateEditor(
  conversationId: string,
  overrides: Partial<ReturnType<typeof notificationGateway>>,
  writableScope?: { identityKey: string; sessionEpoch: number }
) {
  const identityKey = writableScope?.identityKey ?? 'linuxdo:123';
  const item: ForumNotification = {
    ...notification,
    id: `private-topic:${conversationId}`,
    kind: 'private-message',
    source: 'linuxdo',
    unread: false,
    target: { type: 'private-conversation', conversationId }
  };
  const runtime = routeRuntime(
    notificationGateway({
      loadDetail: async () => ({ notification: item, title: '会话', messages: [], reply: { format: 'markdown' } }),
      ...overrides
    })
  );
  runtime.activeSources = ['linuxdo'];
  runtime.identityKeys = { linuxdo: identityKey };
  runtime.identitySignature = identityKey;
  if (writableScope) runtime.composer.ensureWritableSession = async () => ({ source: 'linuxdo', ...writableScope });
  const view = await renderNotificationDetail(runtime, { notification: item, identityKey });
  await fireEvent.press(await view.findByLabelText('回复私信'));
  await readyEditor(view);
  return { view, runtime, item };
}

it.each(['success', 'challenge'])(
  'delivers a shared poll lookup to the topic after the originating message unmounts (%s)',
  async (outcome) => {
    const pending = Promise.withResolvers<void>();
    const rules = { groups: [], canUseStaffResults: false };
    const loadLinuxDoPollCapabilities = jest.fn(async (_identity: string, signal?: AbortSignal) => {
      await pending.promise;
      if (signal?.aborted) throw new RequestCanceledError();
      if (outcome === 'challenge') throw new LinuxDoCloudflareError();
      return rules;
    });
    const { runtime, view } = await openPrivateEditor('9', { loadLinuxDoPollCapabilities });
    await bridge(view, 'REQUEST_HOST_ACTION', { requestId: 'poll', action: 'load-linuxdo-poll-capabilities' });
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
  const response = Promise.withResolvers<{ kind: 'unconfirmed'; message: string }>();
  const replyToConversation = jest.fn<ReturnType<typeof notificationGateway>['replyToConversation']>(
    () => response.promise
  );
  const { item, view } = await openPrivateEditor('42', { replyToConversation }, scope);
  await bridge(view, 'SNAPSHOT', { snapshot: nonEmptyRichSnapshot(1, body) });
  await fireEvent.press(view.getByLabelText('发送回复'));
  await answerEditorSnapshot(view, body);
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
  const snapshot = await changeReplyDraft(hook, body);
  await submitReplyDraft(hook, snapshot);
  expect(alert).not.toHaveBeenCalled();
  expect(hook.result.current.topicSession.state.replyContent).toBe(body);
  expect(fetcher).not.toHaveBeenCalled();
  expect(mockRunLinuxDoAction).not.toHaveBeenCalled();

  await act(async () => response.resolve({ kind: 'unconfirmed', message: '原站未确认发送成功，请刷新会话后确认。' }));
  await view.unmount();
  await submitReplyDraft(hook, snapshot);
  expect(alert).toHaveBeenCalledWith('上次回复可能已发送', expect.any(String), expect.any(Array), expect.anything());
  expect(replyToConversation).toHaveBeenCalledTimes(1);
  expect(fetcher).not.toHaveBeenCalled();
  expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
});
