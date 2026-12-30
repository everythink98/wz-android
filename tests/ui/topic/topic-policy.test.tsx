import {
  mockRunLinuxDoAction,
  runLinuxDoActionActual,
  editableReply,
  epochsWith,
  linuxDoCsrfFetcher,
  cachedTopic,
  fetchCallsByMethod,
  detailFor,
  renderActions,
  seedAndRender,
  rerenderActive,
  seedTopicCache,
  setupTopicActions
} from './topicActionsFixture';
import { testAccountUser } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { render } from '../render';
import { act } from '@testing-library/react-native';
import { waitForState, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { appQueryClient } from '@/platform/query/serverState';
import { captureDiscoursePolicyRead, submitDiscoursePolicy } from '../../../src/forum/discoursePolicyCache';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { TopicDetail } from '@/domain/forum/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { focusManager, QueryObserver, type QueryKey } from '@tanstack/react-query';
import { prepareRequestToSend } from '@/platform/network/request';
import { expectCalledOnce } from '../checks';

describe('topic policy', () => {
  setupTopicActions('linuxdo');

  const policy: DiscoursePostPolicy = {
    postId: '121',
    version: '1',
    acceptLabel: '我已知晓此更新内容',
    revokeLabel: '等我再仔细阅读一番',
    accepted: false,
    revoked: false,
    canAccept: true,
    canRevoke: false
  };

  function createManualTopicObserver(detailKey: QueryKey, queryFn: () => Promise<TopicDetail>) {
    const observer = new QueryObserver(appQueryClient, {
      queryKey: detailKey,
      queryFn,
      staleTime: Infinity,
      retry: false,
      enabled: false
    });
    const unsubscribe = observer.subscribe(() => {});
    const refreshWholeTopic = jest.fn(async () => ((await observer.refetch()).isError ? 'failed' : 'completed'));
    return { observer, unsubscribe, refreshWholeTopic };
  }

  it('submits a policy once and explicitly rereads a topic whose automatic query is disabled', async () => {
    const opening = detailFor('linuxdo', { policy });
    const { detailKey } = seedTopicCache(opening);
    const transport = Promise.withResolvers<Response>();
    const fetcher = linuxDoCsrfFetcher(() => transport.promise, { prepare: false, csrf: 'token' });
    const read = jest.fn(async () => ({
      ...opening,
      policy: { ...policy, accepted: true, canAccept: false, canRevoke: true }
    }));
    const { unsubscribe, refreshWholeTopic } = createManualTopicObserver(detailKey, read);
    const hook = await renderActions({ topicDetail: opening, fetcher, refreshWholeTopic });
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.result.current.actions.setPolicyAcceptance(policy, true);
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(cachedTopic(detailKey)?.policy?.accepted).toBe(false);
    expect(hook.result.current.actions.actionBusy).toBe(true);
    await actResolveAndWait(transport, () => pending, new Response('{"success":"OK"}'));
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      'https://linux.do/session/csrf',
      'https://linux.do/policy/accept'
    ]);
    expectCalledOnce({ read, refreshWholeTopic });
    expect(cachedTopic(detailKey)?.policy?.accepted).toBe(true);
    unsubscribe();
  });

  it.each(['empty receipt', 'lost response'] as const)(
    'blocks another policy write until readback after %s',
    async (outcome) => {
      const opening = detailFor('linuxdo', { policy });
      const notify = jest.fn();
      const fetcher = linuxDoCsrfFetcher(() => {
        if (outcome === 'lost response') throw new Error('response lost');
        return new Response('{}');
      });
      const { hook, detailKey } = await seedAndRender({ topicDetail: opening, fetcher, notify });
      const account = { identityKey: `linuxdo:${testAccountUser('linuxdo').id}`, sessionEpoch: 0 };
      const oldRead = captureDiscoursePolicyRead(appQueryClient, account, opening.id);
      await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
      oldRead(opening);
      await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(cachedTopic(detailKey)?.policy?.accepted).toBe(false);
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('核对'));
      expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('已确认阅读'));
      await act(async () => {
        captureDiscoursePolicyRead(appQueryClient, account, opening.id)(opening);
      });
      await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
      expect(fetcher).toHaveBeenCalledTimes(4);
    }
  );

  it('keeps a policy retry available after a failed CSRF read or an explicit rejection', async () => {
    const opening = detailFor('linuxdo', { policy });
    const fetcher = linuxDoCsrfFetcher(() => new Response('{}', { status: 422 }));
    fetcher.mockImplementationOnce(async (_input, init) => {
      prepareRequestToSend(init);
      throw new Error('csrf offline');
    });
    const { hook } = await seedAndRender({ topicDetail: opening, fetcher });
    for (let i = 0; i < 3; i++) await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
    expect(fetchCallsByMethod(fetcher, 'PUT')).toHaveLength(2);
  });

  it('blocks resubmitting a confirmed policy until a later server read matches the submitted acceptance', async () => {
    const opening = detailFor('linuxdo', { policy });
    const { detailKey } = seedTopicCache(opening);
    const read = jest.fn(async (): Promise<TopicDetail> => {
      throw new Error('refresh offline');
    });
    const { observer, unsubscribe, refreshWholeTopic } = createManualTopicObserver(detailKey, read);
    const fetcher = linuxDoCsrfFetcher(() => new Response('{"success":true}'), { prepare: false, csrf: 'token' });
    const hook = await renderActions({ topicDetail: opening, fetcher, refreshWholeTopic });
    await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
    expect(hook.result.current.actions.policySubmissions[policy.postId]).toMatchObject({
      postId: policy.postId,
      accepted: true
    });
    expect(cachedTopic(detailKey)?.policy?.accepted).toBe(false);
    for (const active of [false, true]) {
      await rerenderActive(hook, active);
      expect(hook.result.current.actions.policySubmissions[policy.postId]).toMatchObject({ accepted: true });
    }
    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicDetail: { ...opening, policy: { ...policy } }
    });
    await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
    expect(fetcher).toHaveBeenCalledTimes(2);
    const refreshed = { ...opening, policy: { ...policy, accepted: true, canAccept: false, canRevoke: true } };
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail: refreshed });
    expect(hook.result.current.actions.policySubmissions[policy.postId]).toMatchObject({ accepted: true });
    read.mockImplementation(async () =>
      captureDiscoursePolicyRead(
        appQueryClient,
        { identityKey: `linuxdo:${testAccountUser('linuxdo').id}`, sessionEpoch: 0 },
        opening.id
      )(refreshed)
    );
    await actAndWait(() => observer.refetch());
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail: refreshed });
    expect(hook.result.current.actions.policySubmissions).toEqual({});
    unsubscribe();
  });

  it('blocks an announcement whose acknowledgement was recorded outside the topic route', async () => {
    const opening = detailFor('linuxdo', { policy });
    seedTopicCache(opening);
    const account = { identityKey: `linuxdo:${testAccountUser('linuxdo').id}`, sessionEpoch: 0 };
    const fetcher = jest.fn<typeof fetch>();
    await act(async () => {
      await submitDiscoursePolicy(appQueryClient, account, policy, true, async () => ({ confirmed: true }));
    });
    const hook = await renderActions({ topicDetail: opening, fetcher });
    expect(hook.result.current.actions.policySubmissions[policy.postId]).toMatchObject({ accepted: true });
    await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rechecks the writable policy ticket after CSRF before sending the PUT', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    let current = true;
    const fetcher = jest.fn(async (input: RequestInfo | URL) => {
      current = false;
      return new Response(String(input).endsWith('/session/csrf') ? '{"csrf":"token"}' : '{"success":true}');
    });
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { policy }),
      fetcher,
      isWritableSessionTicketCurrent: () => current
    });
    await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(hook.result.current.actions.policySubmissions).toEqual({});
  });

  it.each(['background', 'background round trip', 'account', 'topic', 'unmount'] as const)(
    'cancels policy transport during CSRF after %s and sends no late PUT',
    async (change) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const opening = detailFor('linuxdo', { policy });
      const csrf = Promise.withResolvers<Response>();
      let signal: AbortSignal | null | undefined;
      const fetcher = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal;
        return csrf.promise;
      });
      const notify = jest.fn();
      const { hook } = await seedAndRender({ topicDetail: opening, fetcher, notify });
      const { pending } = await actStart(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await act(async () => {
        if (change === 'unmount') await hook.unmount();
        else if (change === 'background round trip') {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
          focusManager.setFocused(undefined);
        } else
          await hook.rerender({
            active: change !== 'background',
            sessionEpochs: epochsWith({ linuxdo: change === 'account' ? 1 : 0 }),
            topicDetail: change === 'topic' ? { ...opening, id: '43' } : opening
          });
      });
      expect(signal?.aborted).toBe(true);
      await actResolveAndWait(csrf, () => pending, new Response('{"csrf":"token"}'));
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(notify).not.toHaveBeenCalled();
    }
  );

  it('ignores a late policy PUT success after the account changes', async () => {
    const response = Promise.withResolvers<Response>();
    const fetcher = linuxDoCsrfFetcher(() => response.promise, { prepare: false, csrf: 'token' });
    const notify = jest.fn();
    const { hook } = await seedAndRender({ topicDetail: detailFor('linuxdo', { policy }), fetcher, notify });
    const { pending } = await actStart(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await hook.rerender({ sessionEpochs: epochsWith({ linuxdo: 1 }) });
    await actResolveAndWait(response, () => pending, new Response('{"success":true}'));
    expect(hook.result.current.actions.policySubmissions).toEqual({});
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps independent submitted policy markers for the opening and a reply', async () => {
    const replyPolicy = { ...policy, postId: '122' };
    const opening = detailFor('linuxdo', { policy });
    const reply = { ...editableReply, policy: replyPolicy, commentId: 122 };
    const fetcher = linuxDoCsrfFetcher(() => new Response('{"success":true}'), { prepare: false, csrf: 'token' });
    const { hook } = await seedAndRender({ topicDetail: opening, topicReplies: [reply], fetcher });
    await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
    await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(replyPolicy, true));
    await actAndWait(() => hook.result.current.actions.setPolicyAcceptance(policy, true));
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(Object.keys(hook.result.current.actions.policySubmissions)).toEqual(['121', '122']);
    await hook.rerender({ sessionEpochs: epochsWith({ linuxdo: 1 }) });
    expect(hook.result.current.actions.policySubmissions).toEqual({});
  });

  it('invalidates a pending policy revoke confirmation when the route leaves the foreground', async () => {
    const acceptedPolicy = { ...policy, accepted: true, canAccept: false, canRevoke: true };
    const { hook } = await seedAndRender({ topicDetail: detailFor('linuxdo', { policy: acceptedPolicy }) });
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    const previous = hook.result.current.actions.setPolicyAcceptance;
    const { pending } = await actStart(() => hook.result.current.actions.setPolicyAcceptance(acceptedPolicy, false));
    expect(dialogs.getByText('撤销阅读确认？')).toBeTruthy();
    const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.style === 'destructive')?.onPress;
    if (!confirm) throw new Error('Missing destructive policy confirmation');
    await rerenderActive(hook, false);
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    await act(async () => {
      confirm();
      await pending;
    });
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    await rerenderActive(hook, true);
    const retired = await actStart(() => previous(acceptedPolicy, false));
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    await retired.pending;
  });

  it('discards a revoke confirmation delivered after leaving and returning to the same topic', async () => {
    const acceptedPolicy = { ...policy, accepted: true, canAccept: false, canRevoke: true };
    const { hook } = await seedAndRender({ topicDetail: detailFor('linuxdo', { policy: acceptedPolicy }) });
    const decision = Promise.withResolvers<boolean>();
    const ask = jest.spyOn(AppDialog, 'ask').mockReturnValueOnce(decision.promise).mockResolvedValueOnce(true);
    const revoke = () => hook.result.current.actions.setPolicyAcceptance(acceptedPolicy, false);
    const { pending } = await actStart(revoke);
    expect(ask).toHaveBeenCalledTimes(1);
    await rerenderActive(hook, false);
    await rerenderActive(hook, true);
    await actResolveAndWait(decision, () => pending, true);
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    await actAndWait(revoke);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
  });
});
