import { type NodeSeekTopicAction, nodeSeekTopicActions, yaohuoTopicActions } from '@/sources/topicActionGateway';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import type { TopicSiteRequests } from './useTopicSiteRequests';

import { isRecord } from '@/domain/forum/html';
import type { TopicDetail, TopicPoll } from '@/domain/forum/models';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import { applyPollVoteToReplies, applyPollVoteToTopic } from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/reader/readerData';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { type DiagnosticTrace, normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import type { RequestDispatchState } from '@/platform/network/request';
import { forumWriteReceiptKeys } from '@/platform/query/serverState';
import { rememberYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';
import {
  discoursePolls,
  discourseVoteReceipt,
  fetchNodeSeekVoteInfo,
  isConfirmedNodeSeekAction
} from '@/sources/topicInteractions';
import type { TopicSessionController } from '../useTopicSessionController';
import {
  canVotePollOnTopic,
  currentTopicActionTopic,
  isNodeSeekActionTopic,
  topicPollVoteActionKey
} from './actionHelpers';
import { confirmTopicAction } from './topicActionConfirmation';
import { type TopicActionDecisionFor, topicActionDecisionMessage } from './topicActionDecision';
import { HandledMutationError, isRawUnauthorized } from './topicActionDelivery';
import type { TopicActionsRuntime, TopicWriteControls } from './topicActionRuntime';
import { updateReplyCache } from './topicReplyWriteCache';

type PollResultApplication = {
  actionTopic: TopicDetail;
  confirmedPoll?: TopicPoll;
  optionIds: string[];
  poll: TopicPoll;
};

type NodeSeekPollWriteReceipt = 'sending' | 'awaiting-read';

type TopicPollActionsInput = Pick<TopicActionsRuntime, 'topicDetail' | 'getNodeSeekUserAgent' | 'notify'> &
  Pick<TopicSiteRequests, 'runNodeSeekRequest' | 'runLinuxDoRequest' | 'runYaohuoRequest'> &
  Pick<
    TopicWriteControls,
    | 'setUnknownAction'
    | 'executeMutation'
    | 'captureConfirmation'
    | 'assertWritableTicket'
    | 'authenticatedFetcher'
    | 'cacheKeys'
  > & {
    selectedTopic: TopicSessionController['state']['selectedTopic'];
    decisionFor: TopicActionDecisionFor;
  };

export function useTopicPollActions({
  topicDetail,
  selectedTopic,
  setUnknownAction,
  getNodeSeekUserAgent,
  notify,
  executeMutation,
  captureConfirmation,
  decisionFor,
  assertWritableTicket,
  authenticatedFetcher,
  cacheKeys,
  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest
}: TopicPollActionsInput) {
  const queryClient = useQueryClient();
  const applyPollResult = useCallback(
    ({ actionTopic, confirmedPoll, optionIds, poll }: PollResultApplication) => {
      const patch = {
        pollId: poll.id,
        pollName: poll.name,
        pollPostId: poll.postId,
        optionIds,
        ...(confirmedPoll ? { confirmedPoll } : {})
      };
      const { detailKey, replyKeys } = cacheKeys(actionTopic);
      queryClient.setQueryData<TopicDetail>(
        detailKey,
        (current) => applyPollVoteToTopic(current || null, patch) || current
      );
      replyKeys.forEach((repliesKey) =>
        updateReplyCache(queryClient, repliesKey, (replies) =>
          applyPollVoteToReplies(replies, patch, actionTopic.source)
        )
      );
    },
    [cacheKeys, queryClient]
  );

  const writeNodeSeekPoll = useCallback(
    async ({
      kind,
      poll,
      request,
      ticket,
      trace,
      isCurrent
    }: {
      kind: 'vote' | 'lock';
      poll: TopicPoll;
      request: NodeSeekTopicAction;
      ticket: WritableSessionTicket;
      trace: DiagnosticTrace;
      isCurrent?: () => boolean;
    }) => {
      const pollId = poll.id;
      if (!pollId) throw new HandledMutationError('投票 id 不正确', 'blocked', 'not_ready');
      const receiptKey = forumWriteReceiptKeys.nodeSeekPoll({
        identityKey: ticket.identityKey,
        sessionEpoch: ticket.sessionEpoch,
        pollId,
        kind
      });
      const receipt = queryClient.getQueryData<NodeSeekPollWriteReceipt>(receiptKey);
      if (receipt === 'sending') {
        const message = '上次投票操作仍在发送，请等待结果';
        notify(message);
        throw new HandledMutationError(message, 'blocked', 'busy');
      }
      let confirmedWrite = false;
      if (!receipt) {
        queryClient.setQueryData<NodeSeekPollWriteReceipt>(receiptKey, 'sending');
        const awaitRead = () =>
          queryClient.setQueryData<NodeSeekPollWriteReceipt>(receiptKey, (current) =>
            current === 'sending' ? 'awaiting-read' : current
          );
        const dispatchState: RequestDispatchState = { mayHaveSent: false };
        try {
          const result = await runNodeSeekRequest(request, trace, ticket, {
            beforeSend: () => {
              if (isCurrent?.() === false) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
            },
            dispatchState,
            notifyFailure: false
          });
          confirmedWrite = isConfirmedNodeSeekAction(result);
        } catch (error) {
          if (error instanceof HandledMutationError && error.serverConfirmed) {
            awaitRead();
            throw error;
          }
          if (
            !dispatchState.mayHaveSent ||
            isRawUnauthorized(error) ||
            (error instanceof HandledMutationError && error.serverRejected)
          ) {
            queryClient.removeQueries({ queryKey: receiptKey, exact: true });
            if (error instanceof HandledMutationError && error.outcome === 'failure') notify(error.message);
            throw error;
          }
        }
        awaitRead();
      }
      try {
        assertWritableTicket(ticket, confirmedWrite);
        const confirmedPoll = await fetchNodeSeekVoteInfo({
          pollId,
          fetcher: withDiagnosticFetcher(trace, authenticatedFetcher),
          userAgent: getNodeSeekUserAgent()
        });
        assertWritableTicket(ticket, confirmedWrite);
        if (kind === 'lock' ? confirmedPoll.closed : confirmedPoll.voted) {
          queryClient.removeQueries({ queryKey: receiptKey, exact: true });
          return { confirmedPoll, refreshFailed: false };
        }
      } catch (error) {
        if (error instanceof HandledMutationError && error.reason === 'stale') throw error;
        if (isRawUnauthorized(error) && (!confirmedWrite || kind === 'vote')) throw error;
      }
      if (confirmedWrite) {
        hintDiagnosticOutcome(trace, 'partial', { source: 'nodeseek', reason: 'refresh_failed' });
        return { confirmedPoll: kind === 'lock' ? { ...poll, closed: true } : undefined, refreshFailed: true };
      }
      const message =
        kind === 'lock'
          ? '投票锁定结果未知，请刷新原站确认，切勿重复提交。'
          : '投票结果未知，请刷新原站确认，切勿重复提交。';
      notify(message);
      throw new HandledMutationError(message, 'failure', 'unconfirmed');
    },
    [assertWritableTicket, authenticatedFetcher, getNodeSeekUserAgent, notify, queryClient, runNodeSeekRequest]
  );

  const votePoll = useCallback(
    async (poll: TopicPoll, optionIds: string[]) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('topic', 'vote', {
        ...(actionTopic ? { source: actionTopic.source } : {}),
        selectedCount: optionIds.length
      });
      const checking =
        isDiscourseSource(actionTopic?.source) && decisionFor({ action: 'vote', poll }).reason === 'verify';
      if (!canVotePollOnTopic(actionTopic) || (!checking && !optionIds.length)) {
        if (!optionIds.length) notify('请选择投票选项');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const actionKey = topicPollVoteActionKey(topicKey(actionTopic), poll);
      const submit = async (isCurrent?: () => boolean) => {
        await executeMutation(actionTopic as TopicDetail, {
          actionKey,
          busy: true,
          decision: { action: 'vote', poll, targetPresent: checking || optionIds.length > 0 },
          trace,
          isCurrent,
          task: async (ticket) => {
            const result = await (async () => {
              if (isNodeSeekActionTopic(actionTopic)) {
                return writeNodeSeekPoll({
                  kind: 'vote',
                  poll,
                  request: nodeSeekTopicActions.vote({ optionIds }),
                  trace,
                  ticket,
                  isCurrent
                });
              }
              if (isDiscourseSource(actionTopic.source)) {
                if (!poll.postId || !poll.name) {
                  throw new HandledMutationError('当前投票信息不完整，刷新主题后再试。', 'blocked', 'not_ready');
                }
                const target = { postId: poll.postId, pollName: poll.name };
                if (checking) {
                  const post = await runLinuxDoRequest({ type: 'get-post', postId: target.postId }, trace, ticket);
                  const current =
                    isRecord(post) && String(post.id) === target.postId && String(post.topic_id) === actionTopic.id
                      ? discoursePolls(post)?.find(
                          (item) =>
                            item.name === target.pollName && (!poll.id || poll.id === poll.name || item.id === poll.id)
                        )
                      : undefined;
                  if (!current) throw new Error('原站仍未确认该投票状态');
                  return { confirmedPoll: current, refreshFailed: false };
                }
                let confirmedPoll: TopicPoll | undefined;
                await runLinuxDoRequest({ type: 'vote', ...target, optionIds }, trace, ticket, {
                  interactionReceipt: {
                    key: actionKey,
                    accepts: (receipt) => {
                      confirmedPoll = discourseVoteReceipt(receipt, { ...target, pollId: poll.id, optionIds });
                      return Boolean(confirmedPoll);
                    }
                  }
                });
                return { confirmedPoll, refreshFailed: false };
              }
              await runYaohuoRequest(
                yaohuoTopicActions.vote({
                  topicId: actionTopic.id,
                  classId: actionTopic.categoryId,
                  voteIds: optionIds
                }),
                trace,
                ticket,
                { kind: 'vote' }
              );
              await rememberYaohuoChoice(ticket.identityKey, actionTopic.id, poll, optionIds).catch(() =>
                notify('投票已提交，本机未能保存所选项。')
              );
              return { confirmedPoll: undefined, refreshFailed: false };
            })();
            return {
              applyResult: () => {
                const voteResult = result;
                if (checking) setUnknownAction(actionKey, false);
                applyPollResult({
                  actionTopic: actionTopic as TopicDetail,
                  confirmedPoll: voteResult.confirmedPoll,
                  optionIds,
                  poll
                });
                if (voteResult.refreshFailed) notify('提交成功但结果刷新失败，请手动刷新。');
              },
              successMessage: () => (checking ? '已核对原站投票状态' : result.refreshFailed ? '' : '投票已提交')
            };
          }
        });
      };
      if (!isNodeSeekActionTopic(actionTopic)) {
        await submit();
        return;
      }
      const isCurrent = captureConfirmation();
      confirmTopicAction(
        '确认提交投票？',
        '提交后不可修改。',
        '提交',
        () => void submit(isCurrent),
        () => finishDiagnosticTrace(trace, 'canceled', { source: actionTopic.source, reason: 'canceled' })
      );
    },
    [
      applyPollResult,
      executeMutation,
      captureConfirmation,
      decisionFor,
      notify,
      runLinuxDoRequest,
      runYaohuoRequest,
      selectedTopic,
      setUnknownAction,
      topicDetail,
      writeNodeSeekPoll
    ]
  );
  const lockNodeSeekPoll = useCallback(
    async (poll: TopicPoll) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const trace = beginDiagnosticTrace('topic', 'manage-poll', {
        ...(actionTopic ? { source: actionTopic.source } : {})
      });
      if (!isNodeSeekActionTopic(actionTopic) || !poll.id) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const actionDetail = actionTopic as TopicDetail;
      const pollId = poll.id;
      const initialDecision = decisionFor({ action: 'manage-poll', poll });
      if (!initialDecision.allowed) {
        const message = topicActionDecisionMessage(initialDecision);
        if (message) notify(message);
        finishDiagnosticTrace(trace, 'blocked', {
          source: 'nodeseek',
          reason: normalizeDiagnosticReason({ reason: initialDecision.reason })
        });
        return;
      }
      const isCurrent = captureConfirmation();
      const submit = async () => {
        await executeMutation(actionDetail, {
          actionKey: `lock:${topicPollVoteActionKey(topicKey(actionTopic), poll)}`,
          busy: true,
          decision: { action: 'manage-poll', poll },
          trace,
          isCurrent,
          task: async (ticket) => {
            const result = await writeNodeSeekPoll({
              kind: 'lock',
              poll,
              request: nodeSeekTopicActions.lockPoll({ pollId }),
              trace,
              ticket,
              isCurrent
            });
            return {
              applyResult: () => {
                const lockResult = result;
                applyPollResult({
                  actionTopic: actionDetail,
                  confirmedPoll: lockResult.confirmedPoll,
                  optionIds: [],
                  poll
                });
                if (lockResult.refreshFailed) notify('锁定成功但结果刷新失败，请手动刷新。');
              },
              successMessage: () => (result.refreshFailed ? '' : '投票已锁定')
            };
          }
        });
      };
      confirmTopicAction(
        '锁定投票？',
        '锁定后普通作者无法重新开启，且不能继续投票。',
        '锁定',
        () => void submit(),
        () => finishDiagnosticTrace(trace, 'canceled', { source: 'nodeseek', reason: 'canceled' })
      );
    },
    [
      applyPollResult,
      decisionFor,
      executeMutation,
      captureConfirmation,
      notify,
      selectedTopic,
      topicDetail,
      writeNodeSeekPoll
    ]
  );
  return { votePoll, lockNodeSeekPoll };
}
