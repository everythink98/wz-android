import {
  renderWithQuery,
  notificationGateway,
  mockDetailNavigationProps,
  notification,
  type FocusTestStackParamList,
  linuxDoDetailTree,
  routeRuntime
} from './notificationRouteFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { createNavigationContainerRef, StackActions } from '@react-navigation/native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import type { ForumNotification } from '@/domain/notifications/models';
import { type NotificationRouteRuntimeValue } from '@/features/notifications/NotificationRouteRuntime';
import { appQueryClient } from '@/platform/query/serverState';
import { act, fireEvent, render, waitFor } from '../render';
import { actAndWait, actStart } from '../../helpers/actAndWait';
import { composerHostMessages } from '../composerHostMessages';
import { webViewMessage } from '../../helpers/nativeEvents';

async function openConversationEditor() {
  appQueryClient.clear();
  const item: ForumNotification = {
    ...notification,
    source: 'linuxdo',
    id: 'conversation:fixture',
    kind: 'private-message',
    unread: false,
    target: { type: 'private-conversation', conversationId: '9' }
  };
  const detail = { notification: item, title: '会话', messages: [], reply: { format: 'markdown' as const } };
  const loadDetail = jest.fn(async () => detail);
  const reply = jest.fn(async () => ({ kind: 'unconfirmed' as const, message: '等待确认' }));
  const runtime: NotificationRouteRuntimeValue = {
    ...routeRuntime(
      notificationGateway({
        loadDetail,
        replyToConversation: reply
      })
    ),
    activeSources: ['linuxdo'],
    identityKeys: { linuxdo: 'linuxdo:7' },
    identitySignature: 'linuxdo:7'
  };
  const navigation = createNavigationContainerRef<FocusTestStackParamList>();
  const view = await renderWithQuery(linuxDoDetailTree(runtime, item, navigation));
  await fireEvent.press(await view.findByLabelText('回复私信'));
  const webView = view.getByTestId('structured-composer-webview');
  await fireEvent(webView, 'loadEnd');
  await fireEvent(webView, 'message', webViewMessage({ type: 'READY', payload: { documentEpoch: 0, revision: 0 } }));

  const onMessage = webView.props.onMessage;
  async function snapshot(requestId?: string) {
    await act(() =>
      onMessage(
        webViewMessage({
          type: 'SNAPSHOT',
          payload: {
            documentEpoch: 0,
            requestId,
            snapshot: {
              markdown: '离开前的输入',
              revision: 1,
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      )
    );
  }
  async function finishClose() {
    const request = composerHostMessages(view).findLast((event) => event.type === 'REQUEST_SNAPSHOT');
    expect(request).toBeDefined();
    await snapshot(request?.payload.requestId);
  }
  return { view, webView, navigation, loadDetail, reply, runtime, item, finishClose, snapshot };
}

describe('confirmed conversation draft dismissal', () => {
  it('offers review before a risky resend and cancels the decision when the draft changes', async () => {
    const { reply } = await openConversationEditor();
    const dialogs = await render(<AppDialogHost />);
    await act(async () => mockDetailNavigationProps.onReplyContentChange?.('原稿'));
    await actAndWait(() => mockDetailNavigationProps.onSubmitReply?.());
    const { pending } = await act(() => ({ pending: mockDetailNavigationProps.onSubmitReply?.() }));
    expect(dialogs.getAllByRole('button').map((button) => button.props.accessibilityLabel)).toEqual([
      '核对会话',
      '仍要重发',
      '取消'
    ]);
    await act(async () => mockDetailNavigationProps.onReplyContentChange?.('新稿'));
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    await pending;
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('saves the closing snapshot while the conversation is covered and keeps the sheet closed on return', async () => {
    const { navigation, reply, finishClose } = await openConversationEditor();
    await act(() => navigation.navigate('Other'));
    await finishClose();
    await act(() => navigation.goBack());
    expect(mockDetailNavigationProps.replyVisible).toBe(false);
    expect(mockDetailNavigationProps.replyContent).toBe('离开前的输入');
    expect(reply).not.toHaveBeenCalled();
  });

  it.each(['synced', 'pending'] as const)(
    'blocks a notification without closing the private editor when the draft snapshot is %s',
    async (state) => {
      const { view, webView, navigation, runtime, snapshot, finishClose, reply } = await openConversationEditor();
      await fireEvent(
        webView,
        'message',
        webViewMessage({
          type: 'STATE_CHANGED',
          payload: { documentEpoch: 0, revision: 1, mode: 'rich', isEmpty: false, canUndo: true, canRedo: false }
        })
      );
      if (state === 'synced') await snapshot();
      expect(mockDetailNavigationProps.replyContent).toBe(state === 'synced' ? '离开前的输入' : '');
      runtime.notificationOpen.isCurrent = (receipt) => receipt === 'first';
      await act(() =>
        navigation.dispatch(
          StackActions.popTo('MainTabs', {
            screen: 'notifications',
            params: { source: 'linuxdo', openReceiptId: 'first' }
          })
        )
      );
      expect(navigation.getCurrentRoute()?.name).toBe('NotificationDetail');
      expect(runtime.notificationOpen.blocked).toHaveBeenCalledWith('first');
      expect(composerHostMessages(view).some((event) => event.type === 'REQUEST_SNAPSHOT')).toBe(false);
      await fireEvent.press(view.getByLabelText('取消'));
      await finishClose();
      expect(navigation.getCurrentRoute()?.name).toBe('NotificationDetail');
      expect(view.getByLabelText('继续编辑私信草稿')).toBeTruthy();
      expect(mockDetailNavigationProps.replyContent).toBe('离开前的输入');
      expect(reply).not.toHaveBeenCalled();
    }
  );

  it('resumes an ordinary removal only after the private editor closes', async () => {
    const { navigation, runtime, finishClose } = await openConversationEditor();
    await act(() => navigation.dispatch(StackActions.popTo('MainTabs', { screen: 'notifications' })));
    expect(navigation.getCurrentRoute()?.name).toBe('NotificationDetail');
    await finishClose();
    expect(navigation.getCurrentRoute()?.name).toBe('MainTabs');
    expect(runtime.notificationOpen.blocked).not.toHaveBeenCalled();
  });

  it.each(['keep', 'cancel', 'epoch', 'new-owner'] as const)(
    'checks a conversation exactly once after accepting the confirmed draft: %s',
    async (outcome) => {
      const { view, webView, navigation, loadDetail, reply, runtime, item } = await openConversationEditor();
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      try {
        await act(async () => mockDetailNavigationProps.onReplyContentChange?.('已确认草稿'));
        await actAndWait(() => mockDetailNavigationProps.onSubmitReply?.());
        const { pending } = await actStart(() => mockDetailNavigationProps.onSubmitReply!());
        expect(alert).toHaveBeenCalledTimes(1);
        const buttons = alert.mock.calls[0][2];
        expect(buttons?.map((button) => button.text)).toContain('核对会话');
        const reads = loadDetail.mock.calls.length;
        const decision = outcome === 'cancel' ? '取消' : '核对会话';
        const onPress = buttons?.find((button) => button.text === decision)?.onPress;
        if (!onPress) throw new Error(`Missing reply decision: ${decision}`);
        await actAndWait(() => {
          onPress();
          return pending;
        });
        if (outcome === 'cancel') {
          expect(reply).toHaveBeenCalledTimes(1);
          expect(loadDetail).toHaveBeenCalledTimes(reads);
          expect(composerHostMessages(view).filter((event) => event.type === 'REQUEST_SNAPSHOT')).toHaveLength(0);
          return;
        }
        const request = composerHostMessages(view).findLast((event) => event.type === 'REQUEST_SNAPSHOT');
        expect(request).toBeDefined();
        if (outcome === 'new-owner') {
          await view.rerender(
            linuxDoDetailTree({ ...runtime, identityKeys: { linuxdo: 'linuxdo:8' } }, item, navigation)
          );
          expect(view.queryByTestId('structured-composer-webview')).toBeNull();
          expect(loadDetail).toHaveBeenCalledTimes(reads);
          return;
        }
        if (outcome === 'epoch') {
          await view.rerender(
            linuxDoDetailTree({ ...runtime, sessionEpochs: { ...runtime.sessionEpochs, linuxdo: 1 } }, item, navigation)
          );
        } else {
          await fireEvent(
            webView,
            'message',
            webViewMessage({
              type: 'ERROR',
              payload: {
                documentEpoch: 0,
                revision: 0,
                requestId: request?.payload.requestId,
                code: 'too-long',
                message: '未取得草稿'
              }
            })
          );
        }
        const keep = await view.findByLabelText('按上次草稿收起，最新输入可能丢失');
        const beforeClose = loadDetail.mock.calls.length;
        await fireEvent.press(keep);
        await waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(beforeClose + 1));
        expect(reply).toHaveBeenCalledTimes(1);
      } finally {
        alert.mockRestore();
        await view.unmount();
      }
    }
  );
});
