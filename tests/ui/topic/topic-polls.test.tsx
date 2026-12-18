import {
  mockPollSql,
  mockLoadProxy,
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
  renderActions,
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
import { appQueryClient, forumWriteReceiptKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { Reply, TopicPoll } from '@/domain/forum/models';
import {
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll,
  type ComposerSnapshot
} from '@/domain/forum/structuredComposer';
import { readNodeSeekPollJournalEntry, saveNodeSeekPollJournalEntry } from '@/platform/persistence/nodeSeekPollJournal';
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

describe('topic polls', () => {
  setupTopicActions();

  it('sends no NodeSeek request when vote confirmation is canceled', async () => {
    const alert = captureAlert();
    const ensureWritableSession = jest.fn(async () => {
      throw new Error('Canceled confirmation must not request a writable session');
    });
    const { hook, detailKey } = await seedAndRender({ ensureWritableSession });
    expect(hook.result.current.actions.decisionFor({ action: 'vote', poll }).allowed).toBe(true);

    await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
    const submit = alert.button({ style: 'destructive' }, 0);
    expect(submit).toBeDefined();
    await act(async () => {
      alert.button({ text: '取消' }, 0)?.();
      submit?.();
    });

    expectNoCalls({ ensureWritableSession, mockRunNodeSeekAction, mockFetchNodeSeekVoteInfo });
    expect(cachedTopic(detailKey)?.polls?.[0]?.voted).not.toBe(true);
  });

  it('grants NodeSeek poll management only to the matching owner before lock', async () => {
    const hook = await renderActions({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: detailFor('nodeseek', { polls: [ownedNodeSeekPoll] })
    });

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
    const alert = captureAlert();
    const ensureWritableSession = jest.fn(async () => {
      throw new Error('Canceled confirmation must not request a writable session');
    });
    const { hook, detailKey } = await seedAndRender({
      ensureWritableSession,
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: detailFor('nodeseek', { polls: [ownedNodeSeekPoll] })
    });

    await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
    const submit = alert.button({ style: 'destructive' }, 0);
    expect(submit).toBeDefined();
    await act(async () => {
      alert.button({ style: 'cancel' }, 0)?.();
      submit?.();
    });

    expectNoCalls({ ensureWritableSession, mockRunNodeSeekAction, mockFetchNodeSeekVoteInfo });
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

  it('locks once, refreshes once, and projects the authoritative poll to topic and replies', async () => {
    const pollReply: Reply = { ...editableReply, polls: [ownedNodeSeekPoll] };
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...ownedNodeSeekPoll, closed: true });
    mockAlertDoublePress('锁定');
    const { hook, detailKey, repliesKey } = await seedAndRender({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: detailFor('nodeseek', { polls: [ownedNodeSeekPoll] }),
      topicReplies: [pollReply]
    });

    await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
    await waitFor(() => expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1));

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

  it('keeps a confirmed lock locally when only the result refresh fails', async () => {
    const notify = jest.fn();
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockRejectedValueOnce(new Error('refresh failed'));
    mockAlertPress('锁定');
    const { hook, detailKey } = await seedAndRender({
      notify,
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: detailFor('nodeseek', { polls: [ownedNodeSeekPoll] })
    });

    await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('锁定成功但结果刷新失败，请手动刷新。'));

    expectCalledOnce({ mockRunNodeSeekAction, mockFetchNodeSeekVoteInfo });
    expect(cachedTopic(detailKey)?.polls?.[0]?.closed).toBe(true);
  });

  function toggleNodeSeekSource() {
    const enabled = { enabledSources: ['nodeseek', 'linuxdo'] as const, enabledSourcesKey: 'nodeseek|linuxdo' };
    const disabled = { enabledSources: ['linuxdo'] as const, enabledSourcesKey: 'linuxdo' };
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
      await actAndWait(() => reopened.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
      await waitFor(() => expect(cachedTopic(detailKey)?.polls?.[0]?.closed).toBe(true));

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(2);
    }
  );

  it('reconciles an unconfirmed NodeSeek vote after re-enabling the source instead of resending different options', async () => {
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
    await act(async () => reopened.result.current.actions.votePoll(poll, ['2']));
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
    const receipts = { queryKey: forumWriteReceiptKeys.source('nodeseek') };
    const { pending } = await actStart(() => hook.result.current.actions.votePoll(poll, ['1']));
    try {
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(appQueryClient.getQueriesData(receipts)).toHaveLength(1);
      await act(async () => {
        resetForumSourceQueries('nodeseek', appQueryClient);
        epoch += 1;
        await hook.rerender({ sessionEpochs: epochsWith({ nodeseek: epoch }) });
      });
    } finally {
      await actResolveAndWait(response, () => pending, Response.json({ success: true }));
    }
    expect(appQueryClient.getQueriesData(receipts)).toEqual([]);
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

  it('keeps a submitted NodeSeek selection without inventing unknown counts when result GET fails', async () => {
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
    mockFetchNodeSeekVoteInfo.mockRejectedValueOnce(new Error('result refresh failed'));
    const notify = jest.fn();
    const alert = mockAlertPress('提交');
    const { hook, detailKey } = await seedAndRender({
      notify,
      topicDetail: detailFor('nodeseek', { polls: [unknownPoll] })
    });

    await actAndWait(() => hook.result.current.actions.votePoll(unknownPoll, ['72']));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('提交成功但结果刷新失败，请手动刷新。'));

    const updatedPoll = cachedTopic(detailKey)?.polls?.[0];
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
    const hook = await renderActions();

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
    const firstHook = await renderActions({ notify, fetcher });
    await submitReplyDraft(firstHook, snapshot);
    const secondHook = await renderActions({ notify, fetcher });
    await submitReplyDraft(secondHook, snapshot);

    expectCalledOnce({ mockRunNodeSeekAction, fetcher });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('结果未知'));
  });

  it('blocks remote poll creation when the durable claim cannot be saved', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_storage_01');
    const notify = jest.fn();
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async () => new Response('{"id":3023}'));
    const hook = await renderActions({ notify, fetcher });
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
      const later = snapshot.pendingNodeSeekPolls[1]!;
      const previous = outcome === 'unknown' ? later : normalizePendingNodeSeekPoll({ ...later, title: '旧投票' });
      await saveNodeSeekPollJournalEntry('nodeseek:123', {
        localId: previous.localId,
        fingerprint: previous.fingerprint,
        remoteId: outcome === 'unknown' ? null : '600'
      });
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const fetcher = preparedFetcher(() => new Response('{"id":701}'));
      const notify = jest.fn();
      const confirmation = mockAlertCancel();
      const { hook } = await seedAndRender({ fetcher, notify, topicReplies: [editableReply] });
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
    const previous = normalizePendingNodeSeekPoll({ ...snapshot.pendingNodeSeekPolls[1]!, title: '旧投票' });
    await saveNodeSeekPollJournalEntry('nodeseek:123', {
      localId: previous.localId,
      fingerprint: previous.fingerprint,
      remoteId: '600'
    });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = preparedFetcher(
      (input) => new Response(String(input).endsWith('/api/vote/info') ? '{"id":701}' : '{"success":true}')
    );
    const confirmation = jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
      expect(fetcher).not.toHaveBeenCalled();
      buttons?.find((button) => button.text === '创建新投票')?.onPress?.();
    });
    const hook = await renderActions({ fetcher });
    await act(async () => hook.result.current.actions.submitReply(snapshot));

    expect(confirmation).toHaveBeenCalledTimes(1);
    expect(fetchPathnames(fetcher)).toEqual(['/api/vote/info', '/api/vote/info', '/api/content/new-comment']);
  });

  it('retires a poll replacement confirmation after leaving the Topic', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_retired_route');
    const previous = normalizePendingNodeSeekPoll({ ...snapshot.pendingNodeSeekPolls[0]!, title: '旧投票' });
    await saveNodeSeekPollJournalEntry('nodeseek:123', {
      localId: previous.localId,
      fingerprint: previous.fingerprint,
      remoteId: '600'
    });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async () => Response.json({ id: 701 }));
    let focused = true;
    const hook = await renderActions({ fetcher, isRouteFocused: () => focused });
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    const { submitting } = await act(() => ({ submitting: hook.result.current.actions.submitReply(snapshot) }));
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
      const firstHook = await renderActions({ fetcher });
      const secondHook = await renderActions({ fetcher, topicDetail: { ...detail, id: '43' } });
      let firstSubmit!: Promise<unknown>;
      let secondSubmit!: Promise<unknown>;
      await act(async () => {
        firstSubmit = firstHook.result.current.actions.submitReply(first);
        secondSubmit = secondHook.result.current.actions.submitReply(second);
      });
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
    const hook = await renderActions({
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
      const hook = await renderActions({ fetcher, isWritableSessionTicketCurrent: () => current });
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
    const hook = await renderActions({ notify });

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
    const hook = await renderActions();

    await submitReplyDraft(hook, snapshot);

    expect(nodeSeekActionPaths()).toEqual(['/api/vote/info', '/api/vote/info', '/api/content/new-comment']);
  });

  it.each([401, 403, 422])('keeps a conflicting HTTP %s poll creation pending across visits', async (status) => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const snapshot = snapshotWithNodeSeekPoll('poll_conflict_' + status);
    const onSessionExpired = jest.fn();
    const fetcher = preparedFetcher(() => Response.json({ success: true, errors: ['operation failed'] }, { status }));
    const first = await renderActions({ fetcher, onSessionExpired });
    await submitReplyDraft(first, snapshot);
    expect(onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    await first.unmount();
    const reopened = await renderActions({ fetcher, sessionEpochs: epochsWith({ nodeseek: 1 }) });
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
    const hook = await renderActions();

    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
      await hook.result.current.actions.submitReply(snapshot);
    });

    expect(nodeSeekActionPaths()).toEqual(['/api/vote/info', '/api/vote/info', '/api/content/new-comment']);
  });
});
