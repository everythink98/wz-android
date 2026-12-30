import { queryPlan } from '../../helpers/readPlans';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import {
  renderWithQuery,
  runtimeNotificationGateway,
  mockDetailNavigationProps,
  notification,
  type FocusTestStackParamList,
  linuxDoDetailTree,
  routeRuntime
} from './notificationRouteFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { createNavigationContainerRef } from '@react-navigation/native';
import { focusManager } from '@tanstack/react-query';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ForumNotification, NotificationDetail } from '@/domain/notifications/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import type { TopicDetail } from '@/domain/forum/models';
import { type NotificationRouteRuntimeValue } from '@/features/notifications/NotificationRouteRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import {
  captureDiscoursePolicyRead,
  readDiscoursePolicyWriteBlock,
  submitDiscoursePolicy
} from '../../../src/forum/discoursePolicyCache';
import { cleanupContentSourceQueries } from '@/app/useContentSourceQueryCleanup';
import { prepareRequestToSend } from '@/platform/network/request';
import { notificationAdapters } from '@/sources/notificationAdapters';
import { act, fireEvent, render, waitFor } from '../render';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';

describe('notification announcement policy', () => {
  async function renderAnnouncementPolicy(initiallyAccepted = false) {
    appQueryClient.clear();
    let accepted = initiallyAccepted;
    let revoked = false;
    let runtime: NotificationRouteRuntimeValue;
    let failRead = false;
    let response: { success?: string } = { success: 'OK' };
    let applyUnconfirmedWrite = false;
    let pendingWrite: Promise<void> | undefined;
    let pendingCsrf: Promise<void> | undefined;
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
      if (path === '/session/csrf') {
        await pendingCsrf;
        return jsonTextResponse({ csrf: 'policy-test-csrf' });
      }
      if (path === '/policy/accept' || path === '/policy/unaccept') {
        expect(init?.method).toBe('PUT');
        writes.push({ path, body: String(init?.body), signal: init?.signal });
        await pendingWrite;
        if (response.success === 'OK' || applyUnconfirmedWrite) {
          accepted = path === '/policy/accept';
          revoked = !accepted;
        }
        return jsonTextResponse(response);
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
    const gateway = runtimeNotificationGateway('linuxdo', () => runtime, {
      adapters: { ...notificationAdapters, linuxdo: { ...notificationAdapters.linuxdo, loadDetail, markRead } },
      readAccess: async () => ({ identityKey: 'linuxdo:7', username: 'policy-reader', userId: '7', fetcher })
    });
    runtime = {
      ...routeRuntime(gateway),
      activeSources: ['linuxdo'],
      identityKeys: { linuxdo: 'linuxdo:7' },
      identitySignature: 'linuxdo:7'
    };
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    const tree = () => linuxDoDetailTree(runtime, item, navigation);
    const view = await renderWithQuery(tree());
    await waitFor(() => expect(view.getByText('阅读确认')).toBeTruthy());
    const initialRead = loadDetail.mock.results[0];
    if (initialRead?.type !== 'return') throw new Error('Expected the opening announcement read');
    return {
      initialDetail: await initialRead.value,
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
      holdCsrf(value: Promise<void>) {
        pendingCsrf = value;
        return fetcher;
      },
      failRead(value: boolean) {
        failRead = value;
      },
      respond(value: typeof response, applyWrite = false) {
        response = value;
        applyUnconfirmedWrite = applyWrite;
      }
    };
  }

  it.each(['return', 'unmount'] as const)('rejects a queued policy acceptance after %s', async (change) => {
    const owner = await renderAnnouncementPolicy();
    const previous = mockDetailNavigationProps.onSetPolicyAcceptance!;
    if (change === 'return') {
      await act(async () => owner.navigation.navigate('Other'));
      await act(async () => owner.navigation.goBack());
    } else await owner.view.unmount();
    await act(async () => previous(true));
    expect(owner.writes).toHaveLength(0);
    if (change === 'return') {
      await act(async () => mockDetailNavigationProps.onSetPolicyAcceptance!(true));
      await waitFor(() => expect(owner.writes).toHaveLength(1));
    }
  });

  it('confirms an already-read announcement through its policy without duplicate submissions', async () => {
    const owner = await renderAnnouncementPolicy();
    const write = Promise.withResolvers<void>();
    owner.holdWrite(write.promise);
    expect(owner.markRead).not.toHaveBeenCalled();
    expect(owner.view.getByText('尚未确认阅读当前版本')).toBeTruthy();
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
    await waitFor(() => expect(owner.writes).toHaveLength(1));
    expect(owner.writes[0]).toMatchObject({ path: '/policy/accept', body: 'post_id=77' });
    expect(owner.view.getByText('尚未确认阅读当前版本')).toBeTruthy();
    await act(async () => write.resolve());
    await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
    expect(owner.writes).toHaveLength(1);
    expect(owner.markRead).not.toHaveBeenCalled();
    expect(owner.view.getByLabelText('等我再仔细阅读一番')).toBeTruthy();
  });

  it.each(['lost response', 'empty receipt'] as const)(
    'shares the policy lock after %s until a fresh read succeeds',
    async (outcome) => {
      const owner = await renderAnnouncementPolicy();
      const account = { identityKey: 'linuxdo:7', sessionEpoch: 0 };
      const original = appQueryClient.getQueryData<NotificationDetail>(owner.queryKey)!.policy!;
      const write = Promise.withResolvers<void>();
      owner.holdWrite(write.promise);
      owner.respond({});
      owner.failRead(true);
      await fireEvent.press(owner.view.getByLabelText('我已知晓此更新内容'));
      await waitFor(() => expect(owner.writes).toHaveLength(1));
      const during = captureDiscoursePolicyRead(appQueryClient, account, '293017');
      expect(readDiscoursePolicyWriteBlock(appQueryClient, account, original)).toBeDefined();
      await act(async () => {
        if (outcome === 'lost response') write.reject(new Error('response lost'));
        else write.resolve();
      });
      await waitFor(() => expect(owner.view.getByRole('button', { name: '重试读取消息' })).toBeTruthy());
      during({ policy: original });
      expect(readDiscoursePolicyWriteBlock(appQueryClient, account, original)).toBeDefined();
      expect(owner.view.getByLabelText('我已知晓此更新内容')).toBeDisabled();
      owner.failRead(false);
      await fireEvent.press(owner.view.getByRole('button', { name: '重试读取消息' }));
      await waitFor(() => expect(owner.view.getByLabelText('我已知晓此更新内容')).toBeEnabled());
      expect(readDiscoursePolicyWriteBlock(appQueryClient, account, original)).toBeUndefined();
      expect(owner.writes).toHaveLength(1);
      expect(owner.markRead).not.toHaveBeenCalled();
    }
  );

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
    await act(async () => write.resolve());
    await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
    expect(owner.loadDetail).toHaveBeenCalledTimes(2);
    expect(owner.view.queryByText('原站尚未明确确认操作结果，请刷新公告核对')).toBeNull();
    expect(owner.view.getByLabelText('等我再仔细阅读一番').props.accessibilityState.disabled).toBe(false);
  });

  it('holds stale policy controls until a confirmed submission can be read back', async () => {
    const owner = await renderAnnouncementPolicy();
    const topicKey = forumQueryKeys.topic(
      queryPlan('linuxdo', 'topic', `authenticated:${initialForumSessionEpochs.linuxdo}`),
      '293017'
    );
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
    const dialogs = await render(<AppDialogHost />);
    const owner = await renderAnnouncementPolicy(true);
    const alert = jest.spyOn(AppDialog, 'show');
    try {
      await fireEvent.press(owner.view.getByLabelText('等我再仔细阅读一番'));
      const confirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '撤销确认')?.onPress;
      expect(confirm).toBeDefined();
      expect(dialogs.getByText('撤销确认')).toBeTruthy();
      await act(async () => owner.navigation.navigate('Other'));
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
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
    const detail = owner.initialDetail;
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
    const enabled = ['linuxdo', 'nodeseek'] as const;
    const disabled = ['nodeseek'] as const;
    cleanupContentSourceQueries(appQueryClient, enabled, disabled);
    cleanupContentSourceQueries(appQueryClient, disabled, enabled);
    owner.loadDetail.mockResolvedValueOnce(detail);
    await act(async () =>
      owner.navigation.navigate('NotificationDetail', { notification: detail.notification, identityKey: 'linuxdo:7' })
    );
    try {
      await waitFor(() => expect(owner.view.getByLabelText('我已知晓此更新内容')).toBeTruthy());
      const action = owner.view.getByLabelText('我已知晓此更新内容');
      await fireEvent.press(action);
      expect(owner.writes).toHaveLength(1);
      expect(action.props.accessibilityState.disabled).toBe(true);
      expect(owner.view.getByText('阅读确认已提交，正在核对原站状态。')).toBeTruthy();
    } finally {
      await act(async () => firstRead.resolve());
    }

    expect(owner.view.getByLabelText('我已知晓此更新内容').props.accessibilityState.disabled).toBe(true);
    await actAndWait(() => appQueryClient.refetchQueries({ queryKey: owner.queryKey, exact: true }));
    await waitFor(() => expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy());
    expect(owner.writes).toHaveLength(1);
  });

  it('blocks an old announcement version while the same post has a newer acknowledgement to reconcile', async () => {
    const owner = await renderAnnouncementPolicy(true);
    const account = { identityKey: 'linuxdo:7', sessionEpoch: 0 };
    const stale = owner.initialDetail;
    const newer = { ...stale.policy, version: '2604181601', revokeLabel: '撤销新版阅读确认' };
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
    try {
      await act(async () => owner.navigation.reset({ index: 0, routes: [{ name: 'Other' }] }));
      await submitDiscoursePolicy(appQueryClient, account, newer, true, async () => ({ confirmed: true }));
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
    const topicKey = forumQueryKeys.topic(queryPlan('linuxdo', 'topic', 'authenticated:0'), topicId);
    const stale = owner.initialDetail;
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
        await submitDiscoursePolicy(appQueryClient, account, stale.policy, true, async () => ({ confirmed: true }));
        captureDiscoursePolicyRead(appQueryClient, account, topicId)({ policy: accepted });
      });
      expect(appQueryClient.getQueryData<TopicDetail>(topicKey)?.policy?.accepted).toBe(true);
      expect(appQueryClient.getQueryData<NotificationDetail>(owner.queryKey)?.policy?.accepted).toBe(true);
    } finally {
      await actResolveAndWait(releaseRead, () => slowRead);
    }
    expect(await owner.view.findByText('先前请求返回的公告正文')).toBeTruthy();
    expect(appQueryClient.getQueryData<TopicDetail>(topicKey)?.policy?.accepted).toBe(true);
    expect(appQueryClient.getQueryData<NotificationDetail>(owner.queryKey)?.policy?.accepted).toBe(true);
    expect(owner.view.getByText('已确认阅读当前版本')).toBeTruthy();
  });

  it('revokes an announcement only once when its action and native confirmation are pressed twice', async () => {
    const owner = await renderAnnouncementPolicy(true);
    const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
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
      await act(async () => write.resolve());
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
    const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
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
      await act(async () => write.resolve());
      await waitFor(() => expect(owner.view.getByText('已撤销阅读确认')).toBeTruthy());
      expect(owner.writes).toHaveLength(1);
    } finally {
      write.resolve();
      alert.mockRestore();
    }
  });

  it('cancels a pending policy preflight even when both focus events land in one render', async () => {
    const owner = await renderAnnouncementPolicy();
    const csrf = Promise.withResolvers<void>();
    const fetcher = owner.holdCsrf(csrf.promise);
    const accept = () => owner.view.getByLabelText('我已知晓此更新内容');
    await fireEvent.press(accept());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      csrf.resolve();
    });
    await waitFor(() => expect(accept()).toBeEnabled());
    expect(owner.writes).toHaveLength(0);
    await fireEvent.press(accept());
    await owner.view.findByText('已确认阅读当前版本');
    expect(owner.writes).toHaveLength(1);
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
        if (change === 'background') await act(async () => focusManager.setFocused(false));
        else await owner.updateRuntime({ identityKeys: { linuxdo: 'linuxdo:8' }, identitySignature: 'linuxdo:8' });
        expect(owner.writes[0]?.signal?.aborted).toBe(true);
        await act(async () => write.resolve());
        expect(owner.loadDetail).toHaveBeenCalledTimes(reads);
        expect(appQueryClient.getQueryData<{ policy: DiscoursePostPolicy }>(owner.queryKey)?.policy.accepted).toBe(
          false
        );
        expect(owner.view.queryByText('已确认阅读当前版本')).toBeNull();
        if (change === 'background') {
          await act(async () => focusManager.setFocused(true));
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
});
