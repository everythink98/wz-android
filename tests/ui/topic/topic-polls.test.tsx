import { mockLoadProxy } from './topicProxyFixture';
import { mockPollSql } from './topicPollJournalFixture';
import {
  mockRunNodeSeekAction,
  runNodeSeekActionActual,
  mockFetchNodeSeekVoteInfo,
  mockRunYaohuoAction,
  runYaohuoActionActual,
  mockRunLinuxDoAction,
  runLinuxDoActionActual,
  poll,
  ownedNodeSeekPoll,
  detail,
  editableReply,
  loggedInStates,
  nodeSeekLoggedInViewModels,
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
  seedTopicCache,
  renderReplyActions,
  renderActions,
  seedAndRenderReply,
  seedAndRender,
  rerenderActive,
  submitReplyDraft,
  setupTopicActions
} from './topicActionsFixture';
import { acceptSubmission, nonEmptyRichSnapshot } from './replySnapshot';
import { parseForumContentHtml } from '@/domain/forum/html';
import { getYaohuoTopicDirect } from '@/sources/yaohuo/reader';
import { buildTopicOpeningContent } from '@/features/topic/model/topicOpeningPresentation';
import { prepareTopicShareContent } from '@/features/topic/topicShareContent';
import * as SecureStore from 'expo-secure-store';
import { casePairs } from '../../helpers/casePairs';
import { testForumUser } from '../../helpers/topicFixtures';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { describe, expect, it, jest } from '@jest/globals';
import { AppDialog, attachDialogHost, type DialogRequest } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { fireEvent, render } from '../render';
import { replyProps, VirtualizedReplyRows } from './replyRowFixture';
import type { TopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { pollSelectionBaseline } from '@/domain/forum/topicPollDisplay';
import { mergedReplyPages, type ReplyWindow } from '@/features/topic/model/replyPagination';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { cleanupContentSourceQueries } from '@/app/useContentSourceQueryCleanup';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { appQueryClient } from '@/platform/query/serverState';
import { refreshTopicOpening } from '../../../src/forum/topicViews';
import { focusManager } from '@tanstack/react-query';
import { forumWrites } from '../../../src/forum/forumWrites';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { Reply, TopicPoll } from '@/domain/forum/models';
import { authenticatedReadScope } from '@/domain/forum/readPlan';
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

function yaohuoVoteTransport(choice: string, receipt?: Promise<void>) {
  mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
  return preparedFetcher(async (_input, init) => {
    if (init?.method === 'GET') {
      return new Response(`
        <div class="vote-container" data-vote-url="/bbs/book_view_toVote.aspx" data-vote-csrf="fixture">
          <button class="vote-button" data-siteid="1000" data-id="42" data-classid="177"
            data-vid="${choice}" data-vpage="1" data-lpage="1">甲</button>
        </div>`);
    }
    if (!receipt) return new Response('');
    await receipt;
    return new Response('<div class="tip">投票成功</div>');
  });
}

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
    ...nonEmptyRichSnapshot(1, markdownLocalIds.map((localId) => nodeSeekPendingPollToken(localId)).join('\n\n')),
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

const readPlanScope = authenticatedReadScope(initialForumSessionEpochs.nodeseek);

function seedNodeSeekPoll(options: Parameters<typeof seedAndRender>[0] = {}) {
  return seedAndRender({ readPlanScope, ...options });
}

function pollOwnerOptions() {
  return {
    siteSessionViewModels: nodeSeekLoggedInViewModels(),
    topicDetail: detailFor('nodeseek', { polls: [ownedNodeSeekPoll] })
  };
}

function nodeSeekPollFetcher(onRequest: Parameters<typeof preparedFetcher>[0]) {
  mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
  mockFetchNodeSeekVoteInfo.mockImplementation(
    jest.requireActual<typeof import('@/sources/nodeseek/actionClient')>('@/sources/nodeseek/actionClient')
      .fetchNodeSeekVoteInfo
  );
  return preparedFetcher(onRequest);
}

function voteResult(selected: string[]) {
  return Response.json({
    id: poll.id,
    voted: true,
    items: poll.options.map(({ id, label }) => ({
      vote_item_id: Number(id),
      text: label,
      voted: selected.includes(id)
    }))
  });
}

function replyPollCards(actions: TopicActionsController, reply: Reply) {
  const props = replyProps({
    reply,
    actions: {
      actionBusy: actions.actionBusy,
      decisionFor: actions.decisionFor,
      onVotePoll: actions.votePoll,
      onLockPoll: actions.lockNodeSeekPoll
    }
  });
  for (const target of reply.polls ?? []) {
    props.pollSelections[`reply-${reply.floor}-${target.id}`] = {
      baseline: pollSelectionBaseline(target),
      choices: [target.options[0].id]
    };
  }
  return <VirtualizedReplyRows props={props} />;
}

function seedPollJournal(current: ComposerSnapshot['pendingNodeSeekPolls'][number], remoteId: string | null) {
  const { localId, fingerprint } =
    remoteId === null ? current : normalizePendingNodeSeekPoll({ ...current, title: '旧投票' });
  return saveNodeSeekPollJournalEntry('nodeseek:123', { localId, fingerprint, remoteId });
}

describe('topic polls', () => {
  setupTopicActions('nodeseek', 'yaohuo', 'linuxdo');

  it.each(['vote', 'lock'] as const)(
    'ignores a late NodeSeek %s after canceling the dialog (WRITE-03)',
    async (action) => {
      const ensureWritableSession = jest.fn(async () => {
        throw new Error('Canceled confirmation must not request a writable session');
      });
      const { hook, detailKey } = await seedNodeSeekPoll({
        ...(action === 'lock' && pollOwnerOptions()),
        ensureWritableSession
      });
      const show = jest.fn<(dialog: DialogRequest | null) => void>();
      const detach = attachDialogHost(show);
      try {
        const { actions } = hook.result.current;
        await actAndWait(() =>
          action === 'lock' ? actions.lockNodeSeekPoll(ownedNodeSeekPoll) : actions.votePoll(poll, ['1'])
        );
        const dialog = show.mock.lastCall![0]!;
        const cancel = dialog.buttons.find((button) => button.style === 'cancel' && button.text === '取消')!;
        const submit = dialog.buttons.find((button) => button.style === 'destructive')!;
        expect(submit.onPress).toBeDefined();
        await act(async () => {
          dialog.press(cancel);
          dialog.press(submit);
        });
        expect(show).toHaveBeenLastCalledWith(null);
        expectNoCalls({ ensureWritableSession, mockRunNodeSeekAction, mockFetchNodeSeekVoteInfo });
        expect(cachedTopic(detailKey)?.polls?.[0]?.[action === 'lock' ? 'closed' : 'voted']).not.toBe(true);
      } finally {
        detach();
      }
    }
  );

  it.each([
    { change: { ownerId: '8' }, reason: 'object-forbidden' },
    { change: { closed: true }, reason: 'already-complete' }
  ])('refuses an ineligible poll lock before confirmation ($reason)', async ({ change, reason }) => {
    const target = { ...ownedNodeSeekPoll, ...change };
    const alert = captureAlert();
    const hook = await renderActions({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: detailFor('nodeseek', { polls: [target] })
    });
    expect(hook.result.current.actions.decisionFor({ action: 'manage-poll', poll: target })).toMatchObject({
      allowed: false,
      reason
    });
    await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll(target));
    expectNoCalls({ spy: alert.spy, mockRunNodeSeekAction });
  });

  it.each([
    { action: 'vote', change: 'closed', calls: 0 },
    { action: 'lock', change: 'closed', calls: 0 },
    { action: 'lock', change: 'owner changed', calls: 0 },
    { action: 'vote', change: 'unchanged', calls: 1 },
    { action: 'lock', change: 'unchanged', calls: 1 }
  ])('checks refreshed NodeSeek poll before $action ($change)', async ({ action, change, calls }) => {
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

    const current =
      change === 'owner changed' ? { ...target, ownerId: '8' } : { ...target, closed: change === 'closed' };
    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicDetail: { ...opening, polls: [current] }
    });
    await act(async () => confirm?.());

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(calls);
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(calls);
  });

  it.each([
    { change: 'removed', polls: [] },
    { change: 'replaced', polls: [{ ...poll, id: '90' }] },
    { change: 'question changed', polls: [{ ...poll, title: 'Reject' }] },
    { change: 'choice rules changed', polls: [{ ...poll, multiple: true, max: 2 }] },
    { change: 'removed option', polls: [{ ...poll, options: [poll.options[1]!] }] },
    { change: 'renamed option', polls: [{ ...poll, options: [{ id: '1', label: 'Changed' }, poll.options[1]!] }] }
  ])('does not send a stale NodeSeek confirmation after $change (WRITE-03)', async ({ polls }) => {
    const alert = captureAlert();
    const fetcher = nodeSeekPollFetcher(() => Response.json({ success: true }));
    const { hook, detailKey } = await seedNodeSeekPoll({ fetcher });
    await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
    const confirm = alert.button({ style: 'destructive' });
    expect(confirm).toBeDefined();
    const topicDetail = { ...detail, polls };
    appQueryClient.setQueryData(detailKey, topicDetail);
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail });
    await actAndWait(() => confirm?.());
    await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
    expect(fetchPathnames(fetcher)).toEqual([]);
  });

  it.each([
    { action: 'vote', change: 'removed' },
    { action: 'lock', change: 'removed' },
    { action: 'vote', change: 'locked in the first page' }
  ])('ignores another copy when the NodeSeek reply for $action is $change (WRITE-03)', async ({ action, change }) => {
    const alert = captureAlert();
    const reply = { ...editableReply, contentHtml: '', polls: [ownedNodeSeekPoll] };
    const { hook, repliesKey } = await seedNodeSeekPoll({ ...pollOwnerOptions(), topicReplies: [reply] });
    const view = await render(replyPollCards(hook.result.current.actions, reply));
    await fireEvent.press(view.getByLabelText(action === 'vote' ? '提交投票' : '锁定投票'));
    const confirm = alert.button({ style: 'destructive' });
    expect(confirm).toBeDefined();
    if (change === 'removed') {
      await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicReplies: [] });
    } else {
      const locked = { ...reply, polls: [{ ...ownedNodeSeekPoll, closed: true }] };
      const overlap: ReplyWindow = {
        pages: [locked, reply].map((item, index) => ({
          items: [item],
          position: index ? { kind: 'cursor', page: 2, offset: null } : { kind: 'start' },
          currentPage: index + 1,
          currentOffset: null,
          hasMore: !index,
          nextPage: index ? null : 2
        }))
      };
      expect(mergedReplyPages(overlap)).toEqual([locked]);
      appQueryClient.setQueryData(repliesKey, overlap);
    }
    await actAndWait(() => confirm?.());
    await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
    expectNoCalls({ mockRunNodeSeekAction, mockFetchNodeSeekVoteInfo });
  });

  it('allows another NodeSeek vote in the same reply while the first needs verification (WRITE-03)', async () => {
    const other = {
      ...poll,
      id: '82',
      options: [
        { id: '3', label: 'Three' },
        { id: '4', label: 'Four' }
      ]
    };
    const reply = { ...editableReply, contentHtml: '', polls: [poll, other] };
    const fetcher = nodeSeekPollFetcher((_, init) => new Response('', { status: init?.method === 'POST' ? 408 : 503 }));
    mockAlertDoublePress('提交');
    const { hook } = await seedNodeSeekPoll({ fetcher, topicReplies: [reply] });
    const cards = () => replyPollCards(hook.result.current.actions, reply);
    const view = await render(cards());
    for (const target of [poll, other]) {
      await fireEvent.press(view.getAllByLabelText('提交投票')[0]);
      await waitForState(() => {
        const { actions } = hook.result.current;
        expect(actions.decisionFor({ action: 'vote', poll: target }).reason).toBe('verify');
        expect(actions.actionBusy).toBe(false);
      });
      await view.rerender(cards());
    }
    expect(view.getAllByLabelText('核对原站投票状态')).toHaveLength(2);
    expect(fetcher.mock.calls.map(([, init]) => init?.body)).toEqual([
      '{"ids":[1]}',
      undefined,
      '{"ids":[3]}',
      undefined
    ]);
  });

  it.each(['admission', 'dispatch'])('stops a NodeSeek vote closed during %s (WRITE-03)', async (stage) => {
    const gate = Promise.withResolvers<void>();
    const entered = jest.fn(() => gate.promise);
    const sent = jest.fn(() => Response.json({ success: true }));
    const dispatch = nodeSeekPollFetcher(sent);
    mockAlertPress('提交');
    const { hook, detailKey } = await seedNodeSeekPoll({
      ensureWritableSession: async (source) => {
        if (stage === 'admission') await entered();
        return { source, identityKey: 'nodeseek:123', sessionEpoch: initialForumSessionEpochs.nodeseek };
      },
      fetcher: async (url, init) => {
        if (stage === 'dispatch') await entered();
        return dispatch(url, init);
      }
    });
    await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
    await waitForState(() => expect(entered).toHaveBeenCalledTimes(1));
    const topicDetail = { ...detail, polls: [{ ...poll, closed: true }] };
    appQueryClient.setQueryData(detailKey, topicDetail);
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail });
    await actResolveAndWait(gate, () => gate.promise);
    await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
    expect(sent).not.toHaveBeenCalled();
  });

  it.each([
    { status: 200, sent: ['1'], selected: ['1'], message: '投票已提交' },
    { status: 408, sent: ['2', '1'], selected: ['1', '2'], message: '投票已提交' },
    { status: 200, sent: ['1'], selected: ['2'], message: '原站记录与本次选择不一致' },
    { status: 408, sent: ['1', '2'], selected: ['1'], message: '原站记录与本次选择不一致' },
    { status: 200, sent: ['1'], selected: ['1', '2'], message: '原站记录与本次选择不一致' },
    { status: 408, sent: ['1'], selected: [], message: '原站显示当前账号已投票' }
  ])(
    'checks NodeSeek POST $status choices $sent against $selected (WRITE-03)',
    async ({ status, sent, selected, message }) => {
      const notify = jest.fn();
      const target = { ...poll, multiple: true };
      const fetcher = nodeSeekPollFetcher((_, init) =>
        init?.method !== 'POST'
          ? voteResult(selected)
          : status === 200
            ? Response.json({ success: true })
            : new Response('', { status })
      );
      mockAlertDoublePress('提交');
      const { hook, detailKey } = await seedNodeSeekPoll({
        fetcher,
        notify,
        topicDetail: { ...detail, polls: [target] }
      });
      await actAndWait(() => hook.result.current.actions.votePoll(target, sent));
      await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
      const current = cachedTopic(detailKey)!.polls![0]!;
      expect(current.options.filter((option) => option.selected).map((option) => option.id)).toEqual(selected);
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: current }).reason).toBe(
        'already-complete'
      );
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
      expect(notify.mock.calls).toEqual([[message]]);
    }
  );

  it('reserves a NodeSeek ballot across two open topics until the first response arrives (WRITE-03)', async () => {
    const submitted = Promise.withResolvers<Response>();
    const fetcher = nodeSeekPollFetcher((_, init) => (init?.method === 'POST' ? submitted.promise : voteResult(['1'])));
    mockAlertPress('提交');
    const first = await seedNodeSeekPoll({ fetcher });
    const second = await seedNodeSeekPoll({ fetcher, topicDetail: { ...detail, id: '43' } });
    await actAndWait(() => first.hook.result.current.actions.votePoll(poll, ['1']));
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await actAndWait(() => second.hook.result.current.actions.votePoll(poll, ['2']));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await actResolveAndWait(submitted, () => submitted.promise, Response.json({ success: true }));
    await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
    for (const { detailKey } of [first, second]) {
      const choices = cachedTopic(detailKey)?.polls?.[0]?.options;
      expect(choices?.filter((option) => option.selected).map((option) => option.id)).toEqual(['1']);
    }
  });

  it('rechecks an uncertain NodeSeek vote from another topic without a second POST (WRITE-03)', async () => {
    const firstResult = Promise.withResolvers<Response>();
    const initialNotify = jest.fn();
    const notify = jest.fn();
    let reads = 0;
    const fetcher = nodeSeekPollFetcher((_, init) => {
      if (init?.method === 'POST') return new Response('', { status: 408 });
      return ++reads === 1 ? firstResult.promise : voteResult(['1']);
    });
    mockAlertPress('提交');
    const first = await seedNodeSeekPoll({ fetcher, notify: initialNotify });
    await actAndWait(() => first.hook.result.current.actions.votePoll(poll, ['1']));
    await waitForState(() => expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1));
    await first.hook.unmount();
    await actResolveAndWait(firstResult, () => firstResult.promise, new Response('', { status: 503 }));
    await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
    const next = await seedNodeSeekPoll({ fetcher, notify, topicDetail: { ...detail, id: '43' } });
    const { actions } = next.hook.result.current;
    const decision = actions.decisionFor({ action: 'vote', poll });
    await actAndWait(() => actions.votePoll(poll, decision.reason === 'verify' ? [] : ['1']));
    await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'GET']);
    expect(decision.reason).toBe('verify');
    expect(initialNotify).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('原站显示当前账号已投票');
    for (const { detailKey } of [first, next]) expect(cachedTopic(detailKey)?.polls?.[0]?.voted).toBe(true);
  });

  it.each(['blur', 'background'])(
    'keeps a late NodeSeek confirmation across cached topics after %s (WRITE-03)',
    async (mode) => {
      const receipt = Promise.withResolvers<Response>();
      const fetcher = nodeSeekPollFetcher((_, init) =>
        init?.method === 'POST' ? Response.json({ success: true }) : receipt.promise
      );
      mockAlertPress('提交');
      const other = seedTopicCache(
        { ...detail, id: '43' },
        [{ ...editableReply, polls: [poll] }],
        initialForumSessionEpochs,
        readPlanScope
      );
      const { hook, detailKey } = await seedNodeSeekPoll({ fetcher });
      await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
      await waitForState(() => expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1));
      try {
        if (mode === 'blur') await rerenderActive(hook, false);
        else await act(async () => focusManager.setFocused(false));
        await actResolveAndWait(receipt, () => receipt.promise, voteResult(['1']));
        await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
      } finally {
        focusManager.setFocused(true);
      }
      const current = cachedTopic(other.detailKey)!;
      await hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs, topicDetail: current });
      const confirmed = current.polls![0]!;
      expect(
        [cachedTopic(detailKey), current, cachedFirstReply(other.repliesKey)].map((item) => item?.polls?.[0]?.voted)
      ).toEqual([true, true, true]);
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: confirmed }).reason).toBe(
        'already-complete'
      );
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
    }
  );

  it.each(['same', 'removed'])(
    'merges a confirmed vote into an older NodeSeek edit with %s poll (WRITE-03)',
    async (mode) => {
      const { hook, detailKey } = await seedNodeSeekPoll();
      const refresh = Promise.withResolvers<typeof detail>();
      const load = jest.fn(() => refresh.promise);
      const pending = refreshTopicOpening(appQueryClient, detailKey, () => true, load);
      await waitForState(() => expect(load).toHaveBeenCalledTimes(1));
      mockAlertPress('提交');
      mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...poll, voted: true });
      await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
      await waitForState(() => expect(cachedTopic(detailKey)?.polls?.[0]?.voted).toBe(true));
      await actResolveAndWait(refresh, () => pending, {
        ...detail,
        title: 'edited',
        polls: mode === 'same' ? [poll] : []
      });
      expect(cachedTopic(detailKey)?.title).toBe('edited');
      expect(cachedTopic(detailKey)?.polls?.map((item) => [item.id, item.voted])).toEqual(
        mode === 'same' ? [['81', true]] : []
      );
    }
  );

  it('locks once and keeps the authoritative poll through an overlapping topic refresh (WRITE-03)', async () => {
    const pollReply: Reply = { ...editableReply, polls: [ownedNodeSeekPoll] };
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    const gate = Promise.withResolvers<TopicPoll>();
    mockFetchNodeSeekVoteInfo.mockReturnValueOnce(gate.promise);
    mockAlertDoublePress('锁定');
    const { hook, detailKey, repliesKey } = await seedNodeSeekPoll({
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
    mockAlertDoublePress('提交');
    const { hook, detailKey } = await seedNodeSeekPoll({
      notify,
      topicDetail: detailFor('nodeseek', { polls: [poll] })
    });
    await actAndWait(() => hook.result.current.actions.votePoll(poll, ['1']));
    await waitFor(() => expect(cachedTopic(detailKey)?.polls?.[0]?.voted).toBe(true));
    const topicDetail = cachedTopic(detailKey)!;
    const current = topicDetail.polls![0]!;
    expect(current.options[0]).toMatchObject({ count: 2, selected: true });
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail });
    const decision = () => hook.result.current.actions.decisionFor({ action: 'vote', poll: current }).reason;
    await waitForState(() => expect(decision()).toBe('verify'));
    await actAndWait(() => hook.result.current.actions.votePoll(current, []));
    await waitForState(() => expect(decision()).toBe('already-complete'));
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(2);
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(cachedTopic(detailKey)?.polls?.[0]?.participantCount).toBe(10);
  });

  it.each(['replacement', 'closed', 'unchanged'])(
    'rechecks the selected linux.do poll at dispatch after %s',
    async (change) => {
      const target = { ...poll, id: '4', name: 'choice', postId: '987654', voted: false };
      const opening = detailFor('linuxdo', { commentId: 987654, polls: [target] });
      const ready = Promise.withResolvers<Response>();
      const sent = jest.fn();
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const fetcher = jest.fn<typeof fetch>(async (input, init) => {
        if (new URL(String(input)).pathname === '/session/csrf') return ready.promise;
        prepareRequestToSend(init);
        sent(init?.method);
        return new Response('');
      });
      const { hook, detailKey } = await seedAndRender({ topicDetail: opening, fetcher });
      const { pending } = await actStart(() => hook.result.current.actions.votePoll(target, ['1']));
      await waitForState(() => expect(fetcher).toHaveBeenCalled());
      const updated = change === 'replacement' ? { ...target, id: '5' } : { ...target, closed: change === 'closed' };
      const next = { ...opening, polls: [updated] };
      appQueryClient.setQueryData(detailKey, next);
      await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail: next });
      await actAndWait(() => {
        ready.resolve(Response.json({ csrf: 'fixture' }));
        return pending;
      });
      expect(sent.mock.calls).toEqual(change === 'unchanged' ? [['PUT']] : []);
    }
  );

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
      const opening = path === '/posts/987654.json';
      return Response.json({
        id: opening ? 987654 : 987655,
        topic_id: 42,
        ...(opening && { polls_votes: { choice: ['1'] } }),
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
    const { hook, detailKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { commentId: 987654, polls: [first] }),
      topicReplies: [{ ...editableReply, commentId: 987655, polls: [second] }],
      fetcher
    });
    const decision = (target: TopicPoll) =>
      hook.result.current.actions.decisionFor({ action: 'vote', poll: target }).reason;
    const submit = (target: TopicPoll, choices: string[]) =>
      actAndWait(() => hook.result.current.actions.votePoll(target, choices));
    await submit(first, ['1']);
    await waitForState(() => expect(decision(first)).toBe('verify'));
    expect(decision(second)).toBe('allowed');
    await submit(second, ['2']);
    await waitForState(() => expect(decision(second)).toBe('verify'));
    await submit(second, []);
    expect(paths).toEqual(['/polls/vote', '/polls/vote', '/posts/987655.json']);
    await waitForState(() => expect(decision(second)).toBe('allowed'));
    expect(decision(first)).toBe('verify');
    await submit(first, []);
    expect(paths.at(-1)).toBe('/posts/987654.json');
    expect(cachedTopic(detailKey)?.polls?.[0]).toMatchObject({
      voted: true,
      options: [{ selected: true }, { selected: false }]
    });
  });

  it.each([
    { evidence: 'already voted', id: 5, votes: { choice: ['1'] }, expected: 'verify' },
    { evidence: 'missing independent id', id: undefined, votes: undefined, expected: 'verify' },
    { evidence: 'unreadable options', id: 5, votes: { choice: null }, expected: 'verify' },
    { evidence: 'unvoted replacement', id: 5, votes: undefined, expected: 'allowed' }
  ])(
    'keeps the original linux.do ballot pending across a same-name replacement, $evidence (WRITE-03)',
    async ({ id, votes, expected }) => {
      const original = { ...poll, id: '4', name: 'choice', postId: '987654', voted: false };
      const replacement = { ...original, id: '5' };
      const otherPoll = { id: 5, name: 'choice', options: [{ id: '1', html: 'One' }] };
      const notify = jest.fn();
      const opening = detailFor('linuxdo', { commentId: 987654, polls: [original] });
      const paths: string[] = [];
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const fetcher = jest.fn<typeof fetch>(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/session/csrf') return Response.json({ csrf: 'fixture' });
        prepareRequestToSend(init);
        paths.push(path);
        if (init?.method === 'PUT') return Response.json({ poll: otherPoll, vote: ['1'] });
        return Response.json({
          id: 987654,
          topic_id: 42,
          polls: [{ ...otherPoll, id }],
          polls_votes: votes
        });
      });
      const { hook, detailKey } = await seedAndRender({ topicDetail: opening, fetcher, notify });
      const decision = (target: TopicPoll) =>
        hook.result.current.actions.decisionFor({ action: 'vote', poll: target }).reason;
      await actAndWait(() => hook.result.current.actions.votePoll(original, ['1']));
      await waitForState(() => expect(decision(original)).toBe('verify'));
      expect(notify.mock.calls).toEqual([['投票结果待核对']]);
      const changed = { ...opening, polls: [replacement] };
      appQueryClient.setQueryData(detailKey, changed);
      await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail: changed });
      expect(decision(replacement)).toBe('verify');
      await actAndWait(() => hook.result.current.actions.votePoll(replacement, []));
      expect(paths).toEqual(['/polls/vote', '/posts/987654.json']);
      expect(decision(original)).toBe('verify');
      await waitForState(() => expect(decision(replacement)).toBe(expected));
      expect(cachedTopic(detailKey)?.polls?.[0]).toMatchObject({ id: '5', voted: false });
    }
  );

  it('keeps a confirmed lock locally when only the result refresh fails', async () => {
    const notify = jest.fn();
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockRejectedValueOnce(new Error('refresh failed'));
    mockAlertPress('锁定');
    const { hook, detailKey } = await seedNodeSeekPoll({ ...pollOwnerOptions(), notify });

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
      const fetcher = preparedFetcher(() => {
        if (failure === 'lost response') throw new Error('response lost');
        return new Response('', { status: 409 });
      });
      mockFetchNodeSeekVoteInfo
        .mockResolvedValueOnce({ ...ownedNodeSeekPoll, closed: false })
        .mockResolvedValueOnce({ ...ownedNodeSeekPoll, closed: true });
      mockAlertPress('锁定');
      const renderOptions = { fetcher, siteSessionViewModels: nodeSeekLoggedInViewModels(), topicDetail: topic };
      const { hook, detailKey } = await seedNodeSeekPoll(renderOptions);

      await actAndWait(() => hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll));
      expect(fetchPathnames(fetcher)).toEqual(['/api/vote/lock/81']);
      expect(fetcher.mock.calls[0][1]?.method).toBe('POST');
      expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
      expect(cachedTopic(detailKey)?.polls?.[0]?.closed).not.toBe(true);
      await hook.unmount();
      toggleNodeSeekSource();
      const { hook: reopened } = await seedNodeSeekPoll(renderOptions);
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
    const fetcher = preparedFetcher(() => new Response('', { status: 408 }));
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...poll, voted: false }).mockResolvedValueOnce({
      ...poll,
      voted: true,
      options: [{ ...poll.options[0]!, selected: true }, poll.options[1]!]
    });
    mockAlertPress('提交');
    const { hook, detailKey } = await seedNodeSeekPoll({ fetcher, topicDetail: topic });
    await act(async () => hook.result.current.actions.votePoll(poll, ['1']));
    expect(fetchPathnames(fetcher)).toEqual(['/api/vote/voteforitem']);
    expect(fetcher.mock.calls[0][1]?.method).toBe('POST');
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
    await hook.unmount();
    toggleNodeSeekSource();
    const { hook: reopened } = await seedNodeSeekPoll({ fetcher, topicDetail: topic });
    expect(reopened.result.current.actions.decisionFor({ action: 'vote', poll }).reason).toBe('verify');
    await act(async () => reopened.result.current.actions.votePoll(poll, []));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(2);
    expect(cachedTopic(detailKey)?.polls?.[0]?.options[0]?.selected).toBe(true);
  });

  it.each(['POST', 'GET'])(
    'does not restore a NodeSeek poll receipt when the original %s resolves after a session reset',
    async (method) => {
      let epoch = initialForumSessionEpochs.nodeseek;
      const response = Promise.withResolvers<Response>();
      const fetcher = nodeSeekPollFetcher((_, init) =>
        init?.method === method ? response.promise : Response.json({ success: true })
      );
      mockAlertPress('提交');
      const { hook, detailKey } = await seedNodeSeekPoll({
        fetcher,
        isWritableSessionTicketCurrent: (ticket) => ticket.sessionEpoch === epoch,
        topicDetail: detailFor('nodeseek', { polls: [poll] })
      });
      const writes = forumWrites(appQueryClient, {
        source: 'nodeseek',
        identityKey: 'nodeseek:123',
        sessionEpoch: epoch
      });
      const nextEpochs = epochsWith({ nodeseek: epoch + 1 });
      const methods = method === 'POST' ? ['POST'] : ['POST', 'GET'];
      const { pending } = await actStart(() => hook.result.current.actions.votePoll(poll, ['1']));
      try {
        await waitForState(() => expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(methods));
        expect(fetchPathnames(fetcher)[0]).toBe('/api/vote/voteforitem');
        expect([...writes.polls.values()].map((poll) => poll.phase)).toEqual(['sending']);
        const decision = () => hook.result.current.actions.decisionFor({ action: 'vote', poll }).reason;
        await waitForState(() => {
          expect(decision()).toBe('pending');
          expect(hook.result.current.actions.actionBusy).toBe(true);
        });
        await act(async () => {
          resetForumSourceQueries('nodeseek', appQueryClient);
          epoch += 1;
          await hook.rerender({ sessionEpochs: nextEpochs, siteSessionViewModels: nodeSeekLoggedInViewModels() });
        });
        const next = seedTopicCache(detail, [], nextEpochs, authenticatedReadScope(epoch));
        expect(decision()).toBe('allowed');
        expect(hook.result.current.actions.actionBusy).toBe(false);
        await actResolveAndWait(
          response,
          () => pending,
          method === 'POST' ? Response.json({ success: true }) : voteResult(['1'])
        );
        await waitForState(() => expect(appQueryClient.isMutating()).toBe(0));
        expect(cachedTopic(detailKey)).toBeUndefined();
        expect(cachedTopic(next.detailKey)?.polls).toEqual([poll]);
      } finally {
        response.resolve(new Response(''));
      }
      expect(writes.polls.size).toBe(0);
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(methods);
      expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(method === 'GET' ? 1 : 0);
    }
  );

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
      const { hook, detailKey } = await seedNodeSeekPoll({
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

  it.each([
    { reason: 'missing vote marker', evidence: { voted: false } },
    { reason: 'another viewer', evidence: { voted: true, viewerId: '88' } },
    { reason: 'another ballot', evidence: { voted: true, id: 'yaohuo-41' } }
  ])('rechecks instead of resending a Yaohuo vote after $reason (WRITE-03)', async ({ evidence }) => {
    const save = jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    const target: TopicPoll = { id: 'yaohuo-42', voted: false, options: [{ id: '1', label: 'A' }] };
    const topic = detailFor('yaohuo', { categoryId: '177', polls: [target] });
    const fetcher = yaohuoVoteTransport('1');
    const getTopic = jest
      .fn(async () => prepareTopicContent({ ...topic, polls: [{ ...target, voted: true }] }))
      .mockResolvedValueOnce(prepareTopicContent({ ...topic, polls: [{ ...target, ...evidence }] }));
    const notify = jest.fn();
    const siteSessionStates = loggedInStates('yaohuo');
    siteSessionStates.yaohuo.currentUser = testForumUser('yaohuo', '7', 'voter');
    const { hook, detailKey } = await seedAndRender({
      topicDetail: topic,
      fetcher,
      notify,
      siteSessionStates,
      interactionReads: { getTopic }
    });
    await actAndWait(() => hook.result.current.actions.votePoll(target, ['1']));
    await waitForState(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: target }).reason).toBe('verify')
    );
    await actAndWait(() => hook.result.current.actions.votePoll(target, []));
    expect(cachedTopic(detailKey)?.polls?.[0]?.voted).toBe(false);
    const action = () => hook.result.current.actions.decisionFor({ action: 'vote', poll: target }).reason;
    await waitForState(() => expect(action()).not.toBe('pending'));
    const second = { action: action(), message: notify.mock.calls.at(-1)?.[0] };
    await actAndWait(() => hook.result.current.actions.votePoll(target, ['1']));
    expect(fetchPathnames(fetcher)).toEqual(['/bbs-42.html', '/bbs/book_view_toVote.aspx']);
    expect(second).toEqual({ action: 'verify', message: expect.stringContaining('待核对') });
    expect(getTopic).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith('原站显示已投');
    expect(save).not.toHaveBeenCalled();
    expect(cachedTopic(detailKey)?.polls?.[0]).toMatchObject({ voted: true });
    expect(cachedTopic(detailKey)?.polls?.[0]?.options[0]?.selected).toBeFalsy();
  });

  it('does not clear a pending Yaohuo vote through a public read (WRITE-03)', async () => {
    const target: TopicPoll = { id: 'yaohuo-42', voted: false, options: [{ id: '9', label: '甲' }] };
    const topicDetail = detailFor('yaohuo', { categoryId: '177', polls: [target] });
    const fetcher = yaohuoVoteTransport('9');
    const getTopic = jest.fn(async () => prepareTopicContent({ ...topicDetail, polls: [{ ...target, voted: true }] }));
    const { hook } = await seedAndRender({ topicDetail, fetcher });
    await actAndWait(() => hook.result.current.actions.votePoll(target, ['9']));
    await waitForState(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: target }).reason).toBe('verify')
    );
    await hook.unmount();
    const reopened = await seedAndRender({
      topicDetail,
      interactionReads: { getTopic },
      readPlanScope: 'public:yaohuo'
    });
    await actAndWait(() => reopened.hook.result.current.actions.votePoll(target, []));
    expect(getTopic).not.toHaveBeenCalled();
    expect(cachedTopic(reopened.detailKey)?.polls?.[0]?.voted).toBe(false);
    expect(fetchPathnames(fetcher)).toEqual(['/bbs-42.html', '/bbs/book_view_toVote.aspx']);
  });

  it('never reopens a confirmed Yaohuo vote when the original card disappears during submission (WRITE-03)', async () => {
    const confirmed = Promise.withResolvers<void>();
    const fetcher = yaohuoVoteTransport('9', confirmed.promise);
    jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    const target: TopicPoll = { id: 'yaohuo-42', voted: false, options: [{ id: '9', label: '甲' }] };
    const topic = detailFor('yaohuo', { categoryId: '177', polls: [target] });
    const restored = {
      ...target,
      voted: true,
      viewerId: '123',
      options: [{ id: 'yaohuo-42-result-1', label: '甲', count: 9, selected: true }]
    };
    const getTopic = jest
      .fn(async () => prepareTopicContent({ ...topic, polls: [restored] }))
      .mockResolvedValueOnce(prepareTopicContent(topic));
    const notify = jest.fn();
    const { hook, detailKey } = await seedAndRender({
      topicDetail: topic,
      fetcher,
      notify,
      interactionReads: { getTopic }
    });
    const vote = () => hook.result.current.actions.votePoll(target, ['9']);
    const decision = () => hook.result.current.actions.decisionFor({ action: 'vote', poll: target });
    const { pending } = await actStart(vote);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    appQueryClient.removeQueries({ queryKey: detailKey, exact: true });
    await actResolveAndWait(confirmed, () => pending);
    expect(notify).toHaveBeenLastCalledWith('已投票，结果暂未更新');
    appQueryClient.setQueryData(detailKey, topic);
    for (let index = 0; index < 2; index++) {
      await waitForState(() => expect(decision()).toMatchObject({ reason: 'verify', voteAccepted: true }));
      await actAndWait(vote);
    }
    expect(getTopic).toHaveBeenCalledTimes(2);
    expect(fetchPathnames(fetcher)).toEqual(['/bbs-42.html', '/bbs/book_view_toVote.aspx']);
    expect(notify).toHaveBeenLastCalledWith('原站显示已投');
    expect(cachedTopic(detailKey)?.polls?.[0]).toMatchObject(restored);
  });

  it('keeps a confirmed Yaohuo vote through a late refresh even when local storage fails', async () => {
    const confirmed = Promise.withResolvers<void>();
    const fetcher = yaohuoVoteTransport('9', confirmed.promise);
    jest.spyOn(SecureStore, 'setItemAsync').mockRejectedValueOnce(new Error('disk'));
    const target: TopicPoll = { id: 'yaohuo-42', voted: false, options: [{ id: '9', label: '甲' }] };
    const notify = jest.fn();
    const { hook, detailKey } = await seedAndRender({
      topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [target] }),
      fetcher,
      notify
    });
    const original = cachedTopic(detailKey)!;
    const { pending } = await actStart(() => hook.result.current.actions.votePoll(target, ['9']));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    const page = Promise.withResolvers<typeof original>();
    const refresh = appQueryClient.fetchQuery({ queryKey: detailKey, staleTime: 0, queryFn: () => page.promise });
    await actResolveAndWait(confirmed, () => pending);
    expect(cachedTopic(detailKey)?.polls?.[0]?.voted).toBe(true);
    await actResolveAndWait(page, () => refresh, { ...original, title: '刷新后的标题' });
    expect(cachedTopic(detailKey)?.title).toBe('刷新后的标题');
    expect(fetchPathnames(fetcher)).toEqual(['/bbs-42.html', '/bbs/book_view_toVote.aspx']);
    expect(notify).toHaveBeenCalledWith('投票已提交，本机未能保存所选项。');
    expect(cachedTopic(detailKey)?.polls?.[0]).toMatchObject({ voted: true, options: [{ selected: true }] });
  });

  it.each(['result', 'choices'] as const)(
    'restores and shares a confirmed Yaohuo vote on a reloaded %s page',
    async (shape) => {
      const store = new Map<string, string>();
      jest.spyOn(SecureStore, 'getItemAsync').mockImplementation(async (key) => store.get(key) ?? null);
      jest.spyOn(SecureStore, 'setItemAsync').mockImplementation(async (key, value) => {
        store.set(key, value);
      });
      const target: TopicPoll = { id: 'yaohuo-42', voted: false, options: [{ id: '9', label: '甲' }] };
      const topic = detailFor('yaohuo', { categoryId: '177', polls: [target] });
      const alert = captureAlert();
      const fetcher = yaohuoVoteTransport('9', Promise.resolve());
      const { hook } = await seedAndRender({ topicDetail: topic, fetcher });
      await actAndWait(() => hook.result.current.actions.votePoll(target, ['9']));
      expect(alert.spy).not.toHaveBeenCalled();
      expect(fetchPathnames(fetcher)).toEqual(['/bbs-42.html', '/bbs/book_view_toVote.aspx']);
      await hook.unmount();

      const options =
        shape === 'result'
          ? '<div class="vote-option-result"><div class="vote-option-label">甲</div><div class="vote-chart-text">100% (5)</div></div>'
          : '<div class="vote-option-row"><span class="vote-option-text">改名后的甲</span><button class="vote-button" data-id="42" data-vid="9"></button></div>';
      const html =
        '<body data-has-voted="true"><script>window.replyDeleteConfig = {myUserId:"123"};</script><div class="content"><div class="bbscontent">正文</div></div>' +
        `<div class="vote-container"><div class="vote-title" data-title="单选投票: 共有5人参与"></div>${options}<div class="vote-message">您已经投过票</div></div></body>`;
      const detail = await getYaohuoTopicDirect({
        topic,
        deferFavorite: true,
        yaohuoFetcher: async () => new Response(html)
      });
      const other = await getYaohuoTopicDirect({
        topic,
        deferFavorite: true,
        yaohuoFetcher: async () => new Response(html.replace('myUserId:"123"', 'myUserId:"456"'))
      });
      expect(other.polls?.[0].options[0].selected).toBeFalsy();
      expect(buildTopicOpeningContent(detail)).toMatchObject({
        standalonePolls: [{ participantCount: 5, options: [{ selected: true }] }]
      });
      const { rows } = prepareTopicShareContent(detail);
      const htmlRows = rows.map((row) => ('html' in row ? row.html : '')).join('');
      const shared = parseForumContentHtml(htmlRows).textContent;
      expect(shared).toContain(shape === 'result' ? '甲 · 5 票' : '改名后的甲');
      expect(shared.match(/甲/g)).toHaveLength(1);
    }
  );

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
    const reply = Promise.withResolvers<Response>();
    const requests: string[] = [];
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      requests.push(`${init?.method || 'GET'} ${pathname}`);
      if (pathname === '/session/csrf') return Response.json({ csrf: 'fixture' });
      if (pathname === '/polls/vote') return reply.promise;
      throw new Error(`Unexpected request: ${pathname}`);
    });
    const { hook, detailKey } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { polls: [linuxDoPoll] }),
      fetcher
    });

    const original = cachedTopic(detailKey)!;
    const { pending } = await actStart(() => hook.result.current.actions.votePoll(linuxDoPoll, ['1']));
    await waitFor(() => expect(requests).toContain('PUT /polls/vote'));
    const page = Promise.withResolvers<typeof original>();
    const refresh = appQueryClient.fetchQuery({ queryKey: detailKey, staleTime: 0, queryFn: () => page.promise });
    await actResolveAndWait(reply, () => pending, Response.json(receipt));
    await actResolveAndWait(page, () => refresh, original);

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

    await submitReplyDraft(hook, snapshot);
    await submitReplyDraft(hook, snapshot);

    const requests = mockRunNodeSeekAction.mock.calls.map(([call]) => call.request);
    expect(requests.map((request) => request.path)).toEqual([
      '/api/vote/info',
      '/api/content/new-comment',
      '/api/content/new-comment'
    ]);
    const { content } = JSON.parse(requests[2]!.body || '{}');
    expect(content).toContain('nsapp://vote?id=3023');
    expect(content).not.toContain('wz:nodeseek-poll');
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
    await act(() => hook.result.current.topicSession.commands.composer.changeSnapshot(snapshot));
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
      await submitReplyDraft(hook, snapshot);

      if (outcome === 'unknown') expect(notify).toHaveBeenCalledWith(expect.stringContaining('结果未知'));
      else expect(confirmation).toHaveBeenCalledTimes(1);
      expect(fetcher).not.toHaveBeenCalled();
      await expect(
        readNodeSeekPollJournalEntry('nodeseek:123', snapshot.pendingNodeSeekPolls[0]!.localId)
      ).resolves.toBeNull();
    }
  );

  it.each(['reply', 'edit'] as const)('blocks a %s with a local poll in fenced code', async (mode) => {
    const snapshot = snapshotWithNodeSeekPolls(['poll_active_reply', 'poll_fenced_reply']);
    const [active, fenced] = snapshot.markdown.split('\n\n');
    snapshot.markdown = `${active}\n\n~~~text\n${fenced}\n~~~`;
    snapshot.mode = 'source';
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({ notify, topicReplies: [editableReply] });
    if (mode === 'edit') await act(async () => hook.result.current.actions.editReply(editableReply));
    await submitReplyDraft(hook, snapshot);

    expect(notify).toHaveBeenCalledWith(expect.stringContaining('本地投票'));
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    await expect(readNodeSeekPollJournalEntry('nodeseek:123', 'poll_active_reply')).resolves.toBeNull();
  });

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
    await submitReplyDraft(hook, snapshot);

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
    const { pending: submitting } = await actStart(() =>
      hook.result.current.actions.submitReply(snapshot, acceptSubmission)
    );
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
      const first = snapshotWithNodeSeekPolls(['poll_parallel_01']);
      const second = kind === 'shared' ? first : snapshotWithNodeSeekPolls(['poll_parallel_02']);
      const responses = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>();
      const fetcher = preparedFetcher((input, init) => {
        if (!String(input).endsWith('/api/vote/info')) return new Response('{"success":true}');
        const response = Promise.withResolvers<Response>();
        responses.set(JSON.parse(String(init?.body)).title, response);
        return response.promise;
      });
      const firstHook = await renderReplyActions({ fetcher });
      const secondHook = await renderReplyActions({ fetcher, topicDetail: { ...detail, id: '43' } });
      const { firstSubmit, secondSubmit } = await act(() => ({
        firstSubmit: firstHook.result.current.actions.submitReply(first, acceptSubmission),
        secondSubmit: secondHook.result.current.actions.submitReply(second, acceptSubmission)
      }));
      const polls = [
        { postId: 42, poll: first.pendingNodeSeekPolls[0]!, remoteId: 700 },
        { postId: 43, poll: second.pendingNodeSeekPolls[0]!, remoteId: kind === 'shared' ? 700 : 701 }
      ];
      const creations = kind === 'shared' ? polls.slice(0, 1) : polls;
      await waitFor(() => expect([...responses.keys()].sort()).toEqual(creations.map(({ poll }) => poll.title).sort()));
      await act(async () => {
        for (const { poll, remoteId } of [...creations].reverse())
          responses.get(poll.title)!.resolve(jsonTextResponse({ id: remoteId }));
        await Promise.all([firstSubmit, secondSubmit]);
      });
      expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/vote/info'))).toHaveLength(
        creations.length
      );
      const comments = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith('/api/content/new-comment'))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(comments).toHaveLength(2);
      for (const { postId, poll, remoteId } of polls) {
        expect(comments).toContainEqual(expect.objectContaining({ postId, content: `nsapp://vote?id=${remoteId}` }));
        await expect(
          readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)
        ).resolves.toMatchObject({ remoteId: String(remoteId) });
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
    const { pending } = await actStart(() => hook.result.current.actions.submitReply(snapshot, acceptSubmission));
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
      const { pending } = await actStart(() => hook.result.current.actions.submitReply(snapshot, acceptSubmission));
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
    ['duplicate tokens and sidecars', snapshotWithNodeSeekPolls(['poll_match_0001', 'poll_match_0001'])],
    [
      'duplicate tokens with distinct sidecars',
      snapshotWithNodeSeekPolls(['poll_match_0001', 'poll_match_0001'], ['poll_match_0001', 'poll_other_0001'])
    ],
    [
      'duplicate tokens with one sidecar',
      snapshotWithNodeSeekPolls(['poll_match_0001', 'poll_match_0001'], ['poll_match_0001'])
    ]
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
      ...nonEmptyRichSnapshot(1, polls.map((poll) => nodeSeekPendingPollToken(poll.localId)).join('\n\n')),
      pendingNodeSeekPolls: polls
    };
    mockRunNodeSeekAction
      .mockResolvedValueOnce({ id: 3026 })
      .mockResolvedValueOnce({ id: 3027 })
      .mockResolvedValueOnce({ success: true });
    const hook = await renderReplyActions();

    await submitReplyDraft(hook, snapshot);

    expect(nodeSeekActionPaths()).toEqual(['/api/vote/info', '/api/vote/info', '/api/content/new-comment']);
    const comment = mockRunNodeSeekAction.mock.calls[2]![0].request;
    expect(JSON.parse(comment.body || '{}').content).toBe('nsapp://vote?id=3026\n\nnsapp://vote?id=3027');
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

    await submitReplyDraft(hook, snapshot);
    await submitReplyDraft(hook, snapshot);

    expect(nodeSeekActionPaths()).toEqual(['/api/vote/info', '/api/vote/info', '/api/content/new-comment']);
  });
});
