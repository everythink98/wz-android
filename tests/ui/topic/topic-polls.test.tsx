import { mockLoadProxy } from './topicProxyFixture';
import { mockPollSql } from './topicPollJournalFixture';
import {
  mockRunNodeSeekAction,
  runNodeSeekActionActual,
  mockFetchNodeSeekVoteInfo,
  mockRunYaohuoAction,
  mockRunLinuxDoAction,
  runLinuxDoActionActual,
  poll,
  ownedNodeSeekPoll,
  detail,
  editableReply,
  nodeSeekLoggedInViewModels,
  plainSnapshot,
  snapshotWithNodeSeekPoll,
  mockAlertPress,
  mockAlertCancel,
  captureAlert,
  epochsWith,
  preparedFetcher,
  nodeSeekActionPaths,
  cachedTopic,
  cachedFirstReply,
  fetchPathnames,
  detailFor,
  renderReplyActions,
  renderActions,
  seedAndRenderReply,
  seedAndRender,
  rerenderActive,
  changeReplyDraft,
  submitReplyDraft,
  setupTopicActions
} from './topicActionsFixture';
import { casePairs } from '../../helpers/casePairs';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { describe, expect, it, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { render } from '../render';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { cleanupContentSourceQueries } from '@/app/useContentSourceQueryCleanup';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { appQueryClient } from '@/platform/query/serverState';
import { forumWrites } from '@/platform/query/forumWrites';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { Reply, TopicPoll } from '@/domain/forum/models';
import {
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll,
  type ComposerSnapshot
} from '@/domain/forum/structuredComposer';
import { readNodeSeekPollJournalEntry, saveNodeSeekPollJournalEntry } from '@/platform/persistence/nodeSeekPollJournal';
import { prepareTopicContent } from '@/domain/forum/topicContentSplit';
import { prepareRequestToSend } from '@/platform/network/request';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { NetworkProxyState } from '@/platform/network/networkProxy';
import { expectCalledOnce, expectNoCalls } from '../checks';

function snapshotWithNodeSeekPolls(markdownLocalIds: string[], sidecarLocalIds = markdownLocalIds): ComposerSnapshot {
  const polls = sidecarLocalIds.map((localId) =>
    normalizePendingNodeSeekPoll({
      localId,
      title: `测试投票 ${localId}`,
      multiple: false,
      isPublic: true,
      options: ['A', 'B']
    })
  );
  return {
    ...plainSnapshot(markdownLocalIds.map((localId) => nodeSeekPendingPollToken(localId)).join('\n\n')),
    pendingNodeSeekPolls: polls
  };
}

function mockAlertDoublePress(text: string) {
  return jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
    const button = buttons?.find((item) => item.text === text);
    button?.onPress?.();
    button?.onPress?.();
  });
}

function pollOwnerOptions() {
  return {
    siteSessionViewModels: nodeSeekLoggedInViewModels(),
    topicDetail: detailFor('nodeseek', { polls: [ownedNodeSeekPoll] })
  };
}

function seedPollJournal(current: ComposerSnapshot['pendingNodeSeekPolls'][number], remoteId: string | null) {
  const { localId, fingerprint } =
    remoteId === null ? current : normalizePendingNodeSeekPoll({ ...current, title: '旧投票' });
  return saveNodeSeekPollJournalEntry('nodeseek:123', { localId, fingerprint, remoteId });
}

function canceledConfirmation() {
  const alert = captureAlert();
  const ensureWritableSession = jest.fn(async () => {
    throw new Error('Canceled confirmation must not request a writable session');
  });
  async function cancelThenSubmit(cancel: { text: string } | { style: string }) {
    const submit = alert.button({ style: 'destructive' }, 0);
    expect(submit).toBeDefined();
    await act(async () => {
      alert.button(cancel, 0)?.();
      submit?.();
    });
    expectNoCalls({ ensureWritableSession, mockRunNodeSeekAction, mockFetchNodeSeekVoteInfo });
  }
  return { ensureWritableSession, cancelThenSubmit };
}
describe('topic polls', () => {
  setupTopicActions('nodeseek', 'yaohuo', 'linuxdo');

  it('sends no NodeSeek request when vote confirmation is canceled', async () => {
    const { ensureWritableSession, cancelThenSubmit } = canceledConfirmation();
    const { hook, detailKey } = await seedAndRender({ ensureWritableSession });
    expect(hook.result.current.actions.decisionFor({ action: 'vote', poll }).allowed).toBe(true);

    await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
    await cancelThenSubmit({ text: '取消' });
    expect(cachedTopic(detailKey)?.polls?.[0]?.voted).not.toBe(true);
  });

  it('grants NodeSeek poll management only to the matching owner before lock', async () => {
    const hook = await renderActions(pollOwnerOptions());

    expect(hook.result.current.actions.decisionFor({ action: 'manage-poll', poll: ownedNodeSeekPoll })).toEqual({
      allowed: true,
      reason: 'allowed'
    });
    expect(
      hook.result.current.actions.decisionFor({ action: 'manage-poll', poll: { ...ownedNodeSeekPoll, ownerId: '8' } })
    ).toEqual({ allowed: false, reason: 'object-forbidden' });
    expect(
      hook.result.current.actions.decisionFor({ action: 'manage-poll', poll: { ...ownedNodeSeekPoll, closed: true } })
    ).toEqual({ allowed: false, reason: 'already-complete' });
  });

  it('sends no request when the poll owner cancels locking', async () => {
    const { ensureWritableSession, cancelThenSubmit } = canceledConfirmation();
    const { hook, detailKey } = await seedAndRender({ ...pollOwnerOptions(), ensureWritableSession });

    await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
    await cancelThenSubmit({ style: 'cancel' });
    expect(cachedTopic(detailKey)?.polls?.[0]?.closed).not.toBe(true);
  });

  it('refuses an already locked poll before opening confirmation', async () => {
    const alert = captureAlert();
    const hook = await renderActions({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: detailFor('nodeseek', { polls: [{ ...ownedNodeSeekPoll, closed: true }] })
    });

    await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll({ ...ownedNodeSeekPoll, closed: true }));

    expectNoCalls({ spy: alert.spy, mockRunNodeSeekAction });
  });

  it.each([
    { action: 'vote', closed: true },
    { action: 'lock', closed: true },
    { action: 'vote', closed: false },
    { action: 'lock', closed: false }
  ] as const)('checks refreshed NodeSeek poll before $action (closed: $closed)', async ({ action, closed }) => {
    const target = action === 'lock' ? ownedNodeSeekPoll : poll;
    const opening = detailFor('nodeseek', { polls: [target] });
    const alert = captureAlert();
    const hook = await renderActions({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: opening
    });
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...target, closed: true });
    await act(async () => {
      if (action === 'lock') await hook.result.current.actions.lockNodeSeekPoll(target);
      else await hook.result.current.actions.votePoll(target, ['1']);
    });
    const confirm = alert.button({ style: 'destructive' });
    expect(confirm).toBeDefined();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();

    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicDetail: { ...opening, polls: [{ ...target, closed }] }
    });
    await act(async () => confirm?.());

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(closed ? 0 : 1);
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(closed ? 0 : 1);
  });

  it('locks once and keeps the authoritative poll through an overlapping topic refresh (WRITE-03)', async () => {
    const pollReply: Reply = { ...editableReply, polls: [ownedNodeSeekPoll] };
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    const gate = Promise.withResolvers<TopicPoll>();
    mockFetchNodeSeekVoteInfo.mockReturnValueOnce(gate.promise);
    mockAlertDoublePress('锁定');
    const { hook, detailKey, repliesKey } = await seedAndRender({
      ...pollOwnerOptions(),
      topicReplies: [pollReply]
    });

    const previous = cachedTopic(detailKey)!;
    const { pending } = await actStart(() => hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
    await waitFor(() => expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1));
    const read = Promise.withResolvers<typeof previous>();
    const refresh = appQueryClient.fetchQuery({ queryKey: detailKey, staleTime: 0, queryFn: () => read.promise });
    await actResolveAndWait(gate, () => pending, { ...ownedNodeSeekPoll, closed: true });
    await waitFor(() => expect(cachedTopic(detailKey)?.polls?.[0]?.closed).toBe(true));
    await actResolveAndWait(read, () => refresh, previous);

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction.mock.calls[0]?.[0].request).toMatchObject({
      path: '/api/vote/lock/81',
      body: JSON.stringify({ locked: true })
    });
    expect(mockRunNodeSeekAction.mock.invocationCallOrder[0]).toBeLessThan(
      mockFetchNodeSeekVoteInfo.mock.invocationCallOrder[0] || 0
    );
    expect(cachedTopic(detailKey)?.polls?.[0]?.closed).toBe(true);
    expect(cachedFirstReply(repliesKey)?.polls?.[0]?.closed).toBe(true);
  });

  it('reads the original NodeSeek vote after a successful submission and failed refresh', async () => {
    const notify = jest.fn();
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      ...poll,
      voted: true,
      participantCount: 10
    });
    mockAlertPress('提交');
    const { hook, detailKey } = await seedAndRender({ notify, topicDetail: detailFor('nodeseek', { polls: [poll] }) });
    await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
    await waitFor(() => expect(cachedTopic(detailKey)?.polls?.[0]?.voted).toBe(true));
    const topicDetail = cachedTopic(detailKey)!;
    const current = topicDetail.polls![0]!;
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail });
    const decision = () => hook.result.current.actions.decisionFor({ action: 'vote', poll: current }).reason;
    await waitForState(() => expect(decision()).toBe('verify'));
    await actAndWait(() => hook.result.current.actions.votePoll(current, []));
    await waitForState(() => expect(decision()).toBe('already-complete'));
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(2);
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(cachedTopic(detailKey)?.polls?.[0]?.participantCount).toBe(10);
  });

  it('checks same-named linux.do polls independently by post', async () => {
    const first = { ...poll, id: 'choice', name: 'choice', postId: '987654' };
    const second = { ...first, postId: '987655' };
    const paths: string[] = [];
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const fetcher = jest.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/session/csrf') return Response.json({ csrf: 'fixture' });
      prepareRequestToSend(init);
      paths.push(path);
      if (init?.method === 'PUT') return new Response('');
      return Response.json({
        id: 987655,
        topic_id: 42,
        polls: [
          {
            name: 'choice',
            status: 'open',
            options: [
              { id: '1', html: 'A' },
              { id: '2', html: 'B' }
            ]
          }
        ]
      });
    });
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { commentId: 987654, polls: [first] }),
      topicReplies: [{ ...editableReply, commentId: 987655, polls: [second] }],
      fetcher
    });
    const decision = (target: TopicPoll) =>
      hook.result.current.actions.decisionFor({ action: 'vote', poll: target }).reason;
    const submit = (target: TopicPoll, choices: string[]) =>
      actAndWait(() => hook.result.current.actions.votePoll(target, choices));
    await submit(first, ['1']);
    expect(decision(first)).toBe('verify');
    expect(decision(second)).toBe('allowed');
    await submit(second, ['2']);
    await submit(second, []);
    expect(paths).toEqual(['/polls/vote', '/polls/vote', '/posts/987655.json']);
    expect(decision(second)).toBe('allowed');
    expect(decision(first)).toBe('verify');
  });

  it('keeps a confirmed lock locally when only the result refresh fails', async () => {
    const notify = jest.fn();
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockRejectedValueOnce(new Error('refresh failed'));
    mockAlertPress('锁定');
    const { hook, detailKey } = await seedAndRender({ ...pollOwnerOptions(), notify });

    await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('锁定成功但结果刷新失败，请手动刷新。'));

    expectCalledOnce({ mockRunNodeSeekAction, mockFetchNodeSeekVoteInfo });
    expect(cachedTopic(detailKey)?.polls?.[0]?.closed).toBe(true);
  });

  function toggleNodeSeekSource() {
    const enabled = ['nodeseek', 'linuxdo'] as const;
    const disabled = ['linuxdo'] as const;
    cleanupContentSourceQueries(appQueryClient, enabled, disabled);
    cleanupContentSourceQueries(appQueryClient, disabled, enabled);
  }

  it.each(['lost response', 'HTTP 409'] as const)(
    'reconciles an ambiguous lock after %s and re-enabling NodeSeek',
    async (failure) => {
      const topic = detailFor('nodeseek', { polls: [ownedNodeSeekPoll] });
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const fetcher = jest.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toMatch(/\/api\/vote\/lock\/81$/);
        expect(prepareRequestToSend(init)?.method).toBe('POST');
        if (failure === 'lost response') throw new Error('response lost');
        return new Response('', { status: 409 });
      });
      mockFetchNodeSeekVoteInfo
        .mockResolvedValueOnce({ ...ownedNodeSeekPoll, closed: false })
        .mockResolvedValueOnce({ ...ownedNodeSeekPoll, closed: true });
      mockAlertPress('锁定');
      const renderOptions = { fetcher, siteSessionViewModels: nodeSeekLoggedInViewModels(), topicDetail: topic };
      const { hook, detailKey } = await seedAndRender(renderOptions);

      await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
      expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
      expect(cachedTopic(detailKey)?.polls?.[0]?.closed).not.toBe(true);
      await hook.unmount();
      toggleNodeSeekSource();
      const { hook: reopened } = await seedAndRender(renderOptions);
      expect(
        reopened.result.current.actions.decisionFor({ action: 'manage-poll', poll: ownedNodeSeekPoll }).reason
      ).toBe('verify');
      await actAndWait(() => reopened.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
      await waitFor(() => expect(cachedTopic(detailKey)?.polls?.[0]?.closed).toBe(true));

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(2);
    }
  );

  it('reconciles an unconfirmed NodeSeek vote after re-enabling the source without asking for another selection', async () => {
    const topic = detailFor('nodeseek', { polls: [poll] });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toMatch(/\/api\/vote\/voteforitem$/);
      expect(prepareRequestToSend(init)?.method).toBe('POST');
      return new Response('', { status: 408 });
    });
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...poll, voted: false }).mockResolvedValueOnce({
      ...poll,
      voted: true,
      options: [{ ...poll.options[0]!, selected: true }, poll.options[1]!]
    });
    mockAlertPress('提交');
    const { hook, detailKey } = await seedAndRender({ fetcher, topicDetail: topic });
    await act(async () => hook.result.current.actions.votePoll(poll, ['1']));
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
    await hook.unmount();
    toggleNodeSeekSource();
    const { hook: reopened } = await seedAndRender({ fetcher, topicDetail: topic });
    expect(reopened.result.current.actions.decisionFor({ action: 'vote', poll }).reason).toBe('verify');
    await act(async () => reopened.result.current.actions.votePoll(poll, []));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(2);
    expect(cachedTopic(detailKey)?.polls?.[0]?.options[0]?.selected).toBe(true);
  });

  it('does not restore a NodeSeek poll receipt when the original POST resolves after a session reset', async () => {
    let epoch = initialForumSessionEpochs.nodeseek;
    const response = Promise.withResolvers<Response>();
    const fetcher = jest.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toMatch(/\/api\/vote\/voteforitem$/);
      expect(prepareRequestToSend(init)?.method).toBe('POST');
      return response.promise;
    });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    mockAlertPress('提交');
    const { hook } = await seedAndRender({
      fetcher,
      isWritableSessionTicketCurrent: (ticket) => ticket.sessionEpoch === epoch,
      topicDetail: detailFor('nodeseek', { polls: [poll] })
    });
    const writes = forumWrites(appQueryClient, {
      source: 'nodeseek',
      identityKey: 'nodeseek:123',
      sessionEpoch: epoch
    });
    const { pending } = await actStart(() => hook.result.current.actions.votePoll(poll, ['1']));
    try {
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect([...writes.polls.values()].map((poll) => poll.phase)).toEqual(['sending']);
      await act(async () => {
        resetForumSourceQueries('nodeseek', appQueryClient);
        epoch += 1;
        await hook.rerender({ sessionEpochs: epochsWith({ nodeseek: epoch }) });
      });
    } finally {
      await actResolveAndWait(response, () => pending, Response.json({ success: true }));
    }
    expect(writes.polls.size).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mockFetchNodeSeekVoteInfo).not.toHaveBeenCalled();
  });

  it('keeps NodeSeek voting at exactly one POST followed by one result GET', async () => {
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({
      ...poll,
      voted: true,
      options: poll.options.map((option) => ({ ...option, selected: option.id === '1' }))
    });
    const alert = mockAlertDoublePress('提交');
    const { hook } = await seedAndRender();

    await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
    await waitFor(() => expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1));

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction.mock.calls[0]?.[0].request.method).toBe('POST');
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction.mock.invocationCallOrder[0]).toBeLessThan(
      mockFetchNodeSeekVoteInfo.mock.invocationCallOrder[0] || 0
    );
    alert.mockRestore();
  });

  it.each([401, 503])(
    'keeps a submitted NodeSeek selection without inventing unknown counts when result GET fails (%s)',
    async (status) => {
      const unknownPoll: TopicPoll = {
        id: '2443',
        title: 'NodeSeek poll',
        options: [
          { id: '71', label: 'A', count: 2 },
          { id: '72', label: 'B' }
        ]
      };
      const recordedEvents = captureDiagnosticEvents();
      mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
      const onSessionExpired = jest.fn();
      mockFetchNodeSeekVoteInfo.mockRejectedValueOnce(
        Object.assign(new Error('result refresh failed'), { reason: 'http-' + status, status })
      );
      const notify = jest.fn();
      const alert = mockAlertPress('提交');
      const { hook, detailKey } = await seedAndRender({
        notify,
        onSessionExpired,
        topicDetail: detailFor('nodeseek', { polls: [unknownPoll] })
      });

      await actAndWait(() => hook.result.current.actions.votePoll(unknownPoll, ['72']));
      await waitFor(() => expect(notify).toHaveBeenCalledWith('提交成功但结果刷新失败，请手动刷新。'));

      const updatedPoll = cachedTopic(detailKey)?.polls?.[0];
      expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
      expectCalledOnce({ mockRunNodeSeekAction, mockFetchNodeSeekVoteInfo });
      expect(updatedPoll).toMatchObject({
        id: '2443',
        voted: true,
        options: [
          { id: '71', count: 2, selected: false },
          { id: '72', selected: true }
        ]
      });
      expect(updatedPoll?.options[1]).not.toHaveProperty('count');
      expect(recordedEvents).toContainEqual(
        expect.objectContaining({ phase: 'finish', outcome: 'partial', reason: 'refresh_failed' })
      );
      alert.mockRestore();
    }
  );

  it('checks the original Yaohuo poll after losing the vote response without sending a second vote', async () => {
    const target: TopicPoll = { id: 'yaohuo-42', voted: false, options: [{ id: '1', label: 'A' }] };
    const topic = detailFor('yaohuo', { categoryId: '177', polls: [target] });
    const fetcher = preparedFetcher(() => new Response(''));
    mockRunYaohuoAction.mockImplementationOnce(async ({ request, fetcher: send }) => {
      await send!(new URL(request.path, 'https://www.yaohuo.me').href, { method: 'POST' });
      return { status: 'unknown', message: '未收到投票结果' };
    });
    const getTopic = jest.fn(async () => prepareTopicContent({ ...topic, polls: [{ ...target, voted: true }] }));
    const { hook, detailKey } = await seedAndRender({ topicDetail: topic, fetcher, interactionReads: { getTopic } });
    await actAndWait(() => hook.result.current.actions.votePoll(target, ['1']));
    await waitForState(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: target }).reason).toBe('verify')
    );
    await actAndWait(() => hook.result.current.actions.votePoll(target, []));
    expectCalledOnce({ mockRunYaohuoAction, getTopic, fetcher });
    expect(cachedTopic(detailKey)?.polls?.[0]).toMatchObject({ voted: true });
    expect(cachedTopic(detailKey)?.polls?.[0]?.options[0]?.selected).toBeFalsy();
  });

  it('does not add NodeSeek confirmation to LinuxDo or Yaohuo polls', async () => {
    const discoursePoll: TopicPoll = {
      id: 'linuxdo-poll',
      name: 'poll_name',
      postId: '42',
      options: [{ id: '1', label: 'A' }]
    };
    const yaohuoPoll: TopicPoll = { id: 'yaohuo-poll', options: [{ id: '1', label: 'A' }] };
    const alert = captureAlert();
    const { hook: linuxHook } = await seedAndRender({ topicDetail: detailFor('linuxdo', { polls: [discoursePoll] }) });
    const { hook: yaohuoHook } = await seedAndRender({
      topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [yaohuoPoll] })
    });

    await act(async () => {
      await linuxHook.result.current.actions.votePoll(discoursePoll, ['1']);
      await yaohuoHook.result.current.actions.votePoll(yaohuoPoll, ['1']);
    });

    expect(alert.spy).not.toHaveBeenCalled();
    expectCalledOnce({ mockRunLinuxDoAction, mockRunYaohuoAction });
  });

  it.each([
    { results: 'on_vote', counts: [8, 3] },
    { results: 'on_close', counts: [] }
  ])('applies the authoritative LinuxDo vote with $results results', async ({ results, counts }) => {
    const linuxDoPoll: TopicPoll = {
      id: '18',
      name: 'poll_name',
      postId: '42',
      options: [
        { id: '1', label: 'A' },
        { id: '2', label: 'B' }
      ]
    };
    const receipt = {
      poll: {
        id: 18,
        name: 'poll_name',
        type: 'regular',
        status: 'open',
        results,
        voters: 11,
        options: linuxDoPoll.options.map(({ id, label }, index) => ({
          id,
          html: label,
          ...(counts[index] !== undefined ? { votes: counts[index] } : {})
        }))
      },
      vote: ['1']
    };
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const requests: string[] = [];
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      requests.push(`${init?.method || 'GET'} ${pathname}`);
      if (pathname === '/session/csrf') return Response.json({ csrf: 'fixture' });
      if (pathname === '/polls/vote') return Response.json(receipt);
      throw new Error(`Unexpected request: ${pathname}`);
    });
    const { hook, detailKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { polls: [linuxDoPoll] }),
      fetcher
    });

    await actAndWait(() => hook.result.current.actions.votePoll(linuxDoPoll, ['1']));

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(requests).toEqual(['GET /session/csrf', 'PUT /polls/vote']);
    const updated = cachedTopic(detailKey)?.polls?.[0];
    expect(updated).toMatchObject({ id: '18', postId: '42', voted: true, participantCount: 11 });
    expect(updated?.options.map(({ count, selected }) => ({ count, selected }))).toEqual([
      { count: counts[0], selected: true },
      { count: counts[1], selected: false }
    ]);
  });

  it('reuses one materialized NodeSeek poll when the reply is manually retried', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_retry_0001');
    mockRunNodeSeekAction
      .mockResolvedValueOnce({ id: 3023 })
      .mockRejectedValueOnce(new Error('reply failed'))
      .mockResolvedValueOnce({ success: true });
    const hook = await renderReplyActions();

    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
      await hook.result.current.actions.submitReply(snapshot);
    });

    const requests = mockRunNodeSeekAction.mock.calls.map(([call]) => call.request);
    expect(requests.map((request) => request.path)).toEqual([
      '/api/vote/info',
      '/api/content/new-comment',
      '/api/content/new-comment'
    ]);
    expect(JSON.parse(requests[2]!.body || '{}').content).toContain('nsapp://vote?id=3023');
    expect(JSON.parse(requests[2]!.body || '{}').content).not.toContain('wz:nodeseek-poll');
  });

  it('blocks a second poll-create attempt after an ambiguous result', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_unknown_01');
    const notify = jest.fn();
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = preparedFetcher(() => {
      throw new Error('timeout');
    });
    const firstHook = await renderReplyActions({ notify, fetcher });
    await submitReplyDraft(firstHook, snapshot);
    const secondHook = await renderReplyActions({ notify, fetcher });
    await submitReplyDraft(secondHook, snapshot);

    expectCalledOnce({ mockRunNodeSeekAction, fetcher });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('结果未知'));
  });

  it('blocks remote poll creation when the durable claim cannot be saved', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_storage_01');
    const notify = jest.fn();
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async () => new Response('{"id":3023}'));
    const hook = await renderReplyActions({ notify, fetcher });
    await changeReplyDraft(hook, snapshot.markdown);
    mockPollSql.failure = 'INSERT INTO nodeseek_poll_journal';
    await submitReplyDraft(hook, snapshot);
    expect(mockPollSql.failure).toBe('');
    expect(fetcher).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('storage unavailable');
    expect(hook.result.current.topicSession.state.replyContent).toBe(snapshot.markdown);
    const poll = snapshot.pendingNodeSeekPolls[0]!;
    await expect(readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)).resolves.toBeNull();
  });

  it.each(casePairs(['reply', 'edit'], ['unknown', 'canceled replacement'], 'second'))(
    'checks every poll before sending a %s with a later %s',
    async (mode, outcome) => {
      const snapshot = snapshotWithNodeSeekPolls(['poll_preflight_a', 'poll_preflight_b']);
      snapshot.markdown = `正文\n\n${snapshot.markdown}`;
      await seedPollJournal(snapshot.pendingNodeSeekPolls[1]!, outcome === 'unknown' ? null : '600');
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const fetcher = preparedFetcher(() => new Response('{"id":701}'));
      const notify = jest.fn();
      const confirmation = mockAlertCancel();
      const { hook } = await seedAndRenderReply({ fetcher, notify, topicReplies: [editableReply] });
      if (mode === 'edit') await act(async () => hook.result.current.actions.editReply(editableReply));
      await act(async () => hook.result.current.actions.submitReply(snapshot));

      if (outcome === 'unknown') expect(notify).toHaveBeenCalledWith(expect.stringContaining('结果未知'));
      else expect(confirmation).toHaveBeenCalledTimes(1);
      expect(fetcher).not.toHaveBeenCalled();
      await expect(
        readNodeSeekPollJournalEntry('nodeseek:123', snapshot.pendingNodeSeekPolls[0]!.localId)
      ).resolves.toBeNull();
    }
  );

  it('confirms a later poll replacement once before creating any poll', async () => {
    const snapshot = snapshotWithNodeSeekPolls(['poll_confirm_a', 'poll_confirm_b']);
    snapshot.markdown = `正文\n\n${snapshot.markdown}`;
    await seedPollJournal(snapshot.pendingNodeSeekPolls[1]!, '600');
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = preparedFetcher(
      (input) => new Response(String(input).endsWith('/api/vote/info') ? '{"id":701}' : '{"success":true}')
    );
    const confirmation = jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
      expect(fetcher).not.toHaveBeenCalled();
      buttons?.find((button) => button.text === '创建新投票')?.onPress?.();
    });
    const hook = await renderReplyActions({ fetcher });
    await act(async () => hook.result.current.actions.submitReply(snapshot));

    expect(confirmation).toHaveBeenCalledTimes(1);
    expect(fetchPathnames(fetcher)).toEqual(['/api/vote/info', '/api/vote/info', '/api/content/new-comment']);
  });

  it('retires a poll replacement confirmation after leaving the Topic', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_retired_route');
    await seedPollJournal(snapshot.pendingNodeSeekPolls[0]!, '600');
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async () => Response.json({ id: 701 }));
    let focused = true;
    const hook = await renderReplyActions({ fetcher, isRouteFocused: () => focused });
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    const { pending: submitting } = await actStart(() => hook.result.current.actions.submitReply(snapshot));
    expect(await dialogs.findByText('创建新投票')).toBeTruthy();
    const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.text === '创建新投票')?.onPress;
    expect(confirm).toBeDefined();
    focused = false;
    await rerenderActive(hook, false);
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    await act(async () => {
      confirm?.();
      await submitting;
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['shared', 'distinct'] as const)(
    'materializes %s poll intents through concurrent retained Topics without losing either result',
    async (kind) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const first = snapshotWithNodeSeekPoll('poll_parallel_01');
      const second = kind === 'shared' ? first : snapshotWithNodeSeekPoll('poll_parallel_02');
      const responses: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
      const fetcher = preparedFetcher((input) => {
        if (!String(input).endsWith('/api/vote/info')) return new Response('{"success":true}');
        const response = Promise.withResolvers<Response>();
        responses.push(response);
        return response.promise;
      });
      const firstHook = await renderReplyActions({ fetcher });
      const secondHook = await renderReplyActions({ fetcher, topicDetail: { ...detail, id: '43' } });
      const { firstSubmit, secondSubmit } = await act(() => ({
        firstSubmit: firstHook.result.current.actions.submitReply(first),
        secondSubmit: secondHook.result.current.actions.submitReply(second)
      }));
      await waitFor(() => expect(responses).toHaveLength(kind === 'shared' ? 1 : 2));
      await act(async () => {
        responses.forEach((response, index) => response.resolve(jsonTextResponse({ id: 700 + index })));
        await Promise.all([firstSubmit, secondSubmit]);
      });
      expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/vote/info'))).toHaveLength(
        kind === 'shared' ? 1 : 2
      );
      expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/content/new-comment'))).toHaveLength(2);
      for (const snapshot of [first, second]) {
        const poll = snapshot.pendingNodeSeekPolls[0]!;
        await expect(
          readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)
        ).resolves.toMatchObject({ remoteId: expect.stringMatching(/^70[01]$/) });
      }
    }
  );

  it('releases an unsent poll claim when the final guard rejects after proxy waiting', async () => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const loaded = Promise.withResolvers<NetworkProxyState>();
    mockLoadProxy.mockReturnValue(loaded.promise);
    const snapshot = snapshotWithNodeSeekPoll('poll_proxy_0001');
    const poll = snapshot.pendingNodeSeekPolls[0]!;
    let current = true;
    const baseFetcher = jest.fn(
      async (input: string) =>
        new Response(String(input).endsWith('/api/vote/info') ? '{"id":703}' : '{"success":true}')
    );
    const proxy = await renderNativeHook(() => useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher }));
    const hook = await renderReplyActions({
      fetcher: (input, init) => proxy.result.current.networkProxyFetcher(String(input), init),
      isWritableSessionTicketCurrent: () => current
    });
    const { pending } = await actStart(() => hook.result.current.actions.submitReply(snapshot));
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
    await expect(readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)).resolves.toMatchObject({
      remoteId: null
    });
    current = false;
    await actResolveAndWait(loaded, () => pending, { enabled: false, activeId: null, profiles: [] });
    expect(baseFetcher).not.toHaveBeenCalled();
    await expect(readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)).resolves.toBeNull();
    current = true;
    await submitReplyDraft(hook, snapshot);
    expect(baseFetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/vote/info',
      '/api/content/new-comment'
    ]);
  });

  it.each(['confirmed', 'unknown', 'rejected', 'unauthorized'] as const)(
    'retains the original account poll result after its ticket changes in flight (%s)',
    async (outcome) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const response = Promise.withResolvers<Response>();
      const snapshot = snapshotWithNodeSeekPoll('poll_stale_0001');
      const poll = snapshot.pendingNodeSeekPolls[0]!;
      let current = true;
      const fetcher = preparedFetcher((input) =>
        String(input).endsWith('/api/vote/info') ? response.promise : new Response('{"success":true}')
      );
      const hook = await renderReplyActions({ fetcher, isWritableSessionTicketCurrent: () => current });
      const { pending } = await actStart(() => hook.result.current.actions.submitReply(snapshot));
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      current = false;
      await act(async () => {
        if (outcome === 'unknown') response.reject(new Error('connection lost'));
        else
          response.resolve(
            new Response(outcome === 'confirmed' ? '{"id":704}' : '{"success":false}', {
              status: outcome === 'confirmed' ? 200 : outcome === 'unauthorized' ? 401 : 400
            })
          );
        await pending;
      });
      const saved = await readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint);
      expect(saved).toEqual(
        outcome === 'rejected' || outcome === 'unauthorized'
          ? null
          : {
              localId: poll.localId,
              fingerprint: poll.fingerprint,
              remoteId: outcome === 'confirmed' ? '704' : null
            }
      );
      await expect(readNodeSeekPollJournalEntry('nodeseek:other', poll.localId, poll.fingerprint)).resolves.toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(1);
      current = true;
      fetcher.mockImplementation(async (input, init) => {
        prepareRequestToSend(init);
        return new Response(String(input).endsWith('/api/vote/info') ? '{"id":705}' : '{"success":true}');
      });
      await submitReplyDraft(hook, snapshot);
      expect(fetchPathnames(fetcher)).toEqual(
        outcome === 'unknown'
          ? ['/api/vote/info']
          : outcome === 'confirmed'
            ? ['/api/vote/info', '/api/content/new-comment']
            : ['/api/vote/info', '/api/vote/info', '/api/content/new-comment']
      );
    }
  );

  it.each([
    ['missing sidecar', snapshotWithNodeSeekPolls(['poll_match_0001', 'poll_missing_01'], ['poll_match_0001'])],
    ['extra sidecar', snapshotWithNodeSeekPolls(['poll_match_0001'], ['poll_match_0001', 'poll_extra_0001'])],
    ['duplicate token', snapshotWithNodeSeekPolls(['poll_match_0001', 'poll_match_0001'])]
  ])('rejects %s before creating a remote poll', async (_name, snapshot) => {
    const notify = jest.fn();
    const hook = await renderReplyActions({ notify });

    await submitReplyDraft(hook, snapshot);

    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('投票'));
  });

  it('allows distinct local polls with identical content', async () => {
    const polls = ['poll_same_0001', 'poll_same_0002'].map((localId) =>
      normalizePendingNodeSeekPoll({
        localId,
        title: '相同投票',
        multiple: false,
        isPublic: true,
        options: ['A', 'B']
      })
    );
    const snapshot: ComposerSnapshot = {
      ...plainSnapshot(polls.map((poll) => nodeSeekPendingPollToken(poll.localId)).join('\n\n')),
      pendingNodeSeekPolls: polls
    };
    mockRunNodeSeekAction
      .mockResolvedValueOnce({ id: 3026 })
      .mockResolvedValueOnce({ id: 3027 })
      .mockResolvedValueOnce({ success: true });
    const hook = await renderReplyActions();

    await submitReplyDraft(hook, snapshot);

    expect(nodeSeekActionPaths()).toEqual(['/api/vote/info', '/api/vote/info', '/api/content/new-comment']);
  });

  it.each([401, 403, 422])('keeps a conflicting HTTP %s poll creation pending across visits', async (status) => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const snapshot = snapshotWithNodeSeekPoll('poll_conflict_' + status);
    const onSessionExpired = jest.fn();
    const fetcher = preparedFetcher(() => Response.json({ success: true, errors: ['operation failed'] }, { status }));
    const first = await renderReplyActions({ fetcher, onSessionExpired });
    await submitReplyDraft(first, snapshot);
    expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    await first.unmount();
    const reopened = await renderReplyActions({ fetcher, sessionEpochs: epochsWith({ nodeseek: 1 }) });
    await submitReplyDraft(reopened, snapshot);
    expect(fetchPathnames(fetcher)).toEqual(['/api/vote/info']);
    const { localId, fingerprint } = snapshot.pendingNodeSeekPolls[0]!;
    await expect(readNodeSeekPollJournalEntry('nodeseek:123', localId, fingerprint)).resolves.toMatchObject({
      remoteId: null
    });
  });

  it('allows manual poll-create retry after an explicit server rejection', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_reject_0001');
    const rejected = Object.assign(new Error('invalid poll'), { serverRejected: true });
    mockRunNodeSeekAction
      .mockRejectedValueOnce(rejected)
      .mockResolvedValueOnce({ id: 3024 })
      .mockResolvedValueOnce({ success: true });
    const hook = await renderReplyActions();

    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
      await hook.result.current.actions.submitReply(snapshot);
    });

    expect(nodeSeekActionPaths()).toEqual(['/api/vote/info', '/api/vote/info', '/api/content/new-comment']);
  });
});
