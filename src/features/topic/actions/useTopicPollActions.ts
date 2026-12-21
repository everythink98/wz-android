import { projectQueryData } from '@/platform/query/queryEntry';
import { type NodeSeekTopicAction, nodeSeekTopicActions, yaohuoTopicActions } from '@/sources/topicActionGateway';
import { useCallback } from 'react';
import type {
  TopicMutationTools,
  TopicActionsRuntime,
  TopicWriteControls,
  TopicActionScope
} from './topicActionRuntime';
import type { SiteActionRequests } from './useTopicSiteRequests';

import { authenticatedReadAt } from '@/domain/forum/readPlan';
import { isRecord } from '@/domain/forum/html';
import type { Topic, TopicDetail, TopicPoll } from '@/domain/forum/models';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import { applyPollVoteToReplies, applyPollVoteToTopic } from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/reader/readerData';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { type DiagnosticTrace, normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import type { RequestDispatchState } from '@/platform/network/request';
import { forumWrites } from '@/platform/query/forumWrites';
import { rememberYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';
import {
  discoursePolls,
  discourseVoteReceipt,
  fetchNodeSeekVoteInfo,
  isConfirmedNodeSeekAction
} from '@/sources/topicInteractions';
import { canVotePollOnTopic, topicPollLockActionKey, topicPollVoteActionKey } from './actionHelpers';
import { confirmTopicAction } from './topicActionConfirmation';
import { topicActionDecisionMessage } from './topicActionDecision';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import {
  unconfirmedWriteFailure,
  HandledMutationError,
  TopicWriteFailure,
  writeDeliveryOutcome
} from './topicActionDelivery';
import { updateReplyWindows } from '../model/topicReplyViews';

type PollResultApplication = {
  actionKey: string;
  actionTopic: Topic;
  confirmedPoll?: TopicPoll;
  optionIds: string[];
  poll: TopicPoll;
};

export function useTopicPollActions({
  readGateway,
  getNodeSeekUserAgent,
  notify,
  executeMutation,
  actionDialogSignal,
  ownsActionVisit,
  decisionFor,
  assertWritableTicket,
  reject401Fetcher,
  reportAccountError,
  cacheKeys,
  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest,
  queryClient,
  actionTopic
}: TopicMutationTools &
  SiteActionRequests &
  Pick<TopicActionsRuntime, 'getNodeSeekUserAgent' | 'readGateway'> &
  Pick<TopicWriteControls, 'assertWritableTicket' | 'reject401Fetcher' | 'reportAccountError' | 'ownsActionVisit'> &
  Pick<TopicActionScope, 'actionTopic' | 'actionDialogSignal' | 'decisionFor'>) {
  const applyPollResult = useCallback(
    ({ actionKey, actionTopic, confirmedPoll, optionIds, poll }: PollResultApplication) => {
      const patch = {
        pollId: poll.id,
        pollName: poll.name,
        pollPostId: poll.postId,
        optionIds,
        ...(confirmedPoll ? { confirmedPoll } : {})
      };
      const keys = cacheKeys(actionTopic);
      projectQueryData<TopicDetail>(
        queryClient,
        keys.detailKey,
        (current) => applyPollVoteToTopic(current, patch),
        actionKey
      );
      updateReplyWindows(
        queryClient,
        keys,
        (replies) => applyPollVoteToReplies(replies, patch, actionTopic.source),
        actionKey
      );
    },
    [cacheKeys, queryClient]
  );

  const writeNodeSeekPoll = useCallback(
    async ({
      kind,
      dispatchState,
      key,
      poll,
      request,
      ticket,
      trace,
      isCurrent
    }: {
      kind: 'vote' | 'lock';
      dispatchState: RequestDispatchState;
      poll: TopicPoll;
      key: string;
      request: NodeSeekTopicAction<'interaction'> | undefined;
      ticket: WritableSessionTicket;
      trace: DiagnosticTrace;
      isCurrent?: () => boolean;
    }) => {
      const pollId = poll.id;
      if (!pollId) throw new HandledMutationError('投票 id 不正确', 'blocked', 'not_ready');
      const session = forumWrites(queryClient, ticket);
      const receipt = session.polls.get(key);
      if (receipt?.phase === 'sending') {
        const message = '上次投票操作仍在发送，请等待结果';
        notify(message);
        throw new HandledMutationError(message, 'blocked', 'busy');
      }
      let confirmedWrite = false;
      const token = receipt?.token ?? Symbol('poll');
      const owns = () => session.polls.get(key)?.token === token;
      const assertCurrent = () => {
        assertWritableTicket(ticket, confirmedWrite);
        if (!owns()) throw new HandledMutationError('投票状态已变化', 'stale', 'stale', confirmedWrite);
      };
      if (!receipt) {
        if (!request) throw new HandledMutationError('投票状态已变化', 'stale', 'stale');
        session.updatePoll(key, { phase: 'sending', token });
        const awaitRead = () => {
          if (owns()) session.updatePoll(key, { phase: 'awaiting-read', token });
        };
        try {
          const result = await runNodeSeekRequest(request, trace, ticket, {
            beforeSend: () => {
              assertCurrent();
              if (isCurrent?.() === false) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
            },
            dispatchState,
            notifyFailure: false
          });
          confirmedWrite = isConfirmedNodeSeekAction(result);
        } catch (error) {
          const outcome = writeDeliveryOutcome({ dispatchState }, error);
          if (outcome === 'confirmed' || (outcome === 'uncertain' && isRawUnauthorized(error))) {
            awaitRead();
            throw new TopicWriteFailure(outcome, error);
          }
          if (outcome === 'not-sent' || outcome === 'rejected') {
            if (owns()) session.updatePoll(key, null);
            if (error instanceof HandledMutationError && error.outcome === 'failure') notify(error.message);
            throw new TopicWriteFailure(outcome, error);
          }
        }
        awaitRead();
      }
      try {
        assertCurrent();
        const confirmedPoll = await fetchNodeSeekVoteInfo({
          pollId,
          fetcher: withDiagnosticFetcher(trace, reject401Fetcher),
          userAgent: getNodeSeekUserAgent()
        });
        assertCurrent();
        if (kind === 'lock' ? confirmedPoll.closed : confirmedPoll.voted) {
          session.updatePoll(key, null);
          return { confirmedPoll, checked: Boolean(receipt), refreshFailed: false };
        }
      } catch (error) {
        if (error instanceof HandledMutationError && error.reason === 'stale') throw error;
        if (isRawUnauthorized(error)) {
          if (!confirmedWrite) throw new TopicWriteFailure(receipt ? 'not-sent' : 'uncertain', error);
          reportAccountError(error, ticket, trace);
        }
      }
      if (confirmedWrite) {
        return {
          confirmedPoll: kind === 'lock' ? { ...poll, closed: true } : undefined,
          checked: false,
          refreshFailed: true
        };
      }
      const message =
        kind === 'lock'
          ? '投票锁定结果未知，请刷新原站确认，切勿重复提交。'
          : '投票结果未知，请刷新原站确认，切勿重复提交。';
      notify(message);
      throw new TopicWriteFailure(
        receipt ? 'not-sent' : 'uncertain',
        new HandledMutationError(message, 'failure', 'unconfirmed')
      );
    },
    [
      assertWritableTicket,
      reject401Fetcher,
      getNodeSeekUserAgent,
      notify,
      queryClient,
      reportAccountError,
      runNodeSeekRequest
    ]
  );

  const votePoll = useCallback(
    async (poll: TopicPoll, optionIds: string[]) => {
      const trace = beginDiagnosticTrace('topic', 'vote', {
        ...(actionTopic ? { source: actionTopic.source } : {}),
        selectedCount: optionIds.length
      });
      const checking = decisionFor({ action: 'vote', poll }).reason === 'verify';
      if (!canVotePollOnTopic(actionTopic) || (!checking && !optionIds.length)) {
        if (!optionIds.length) notify('请选择投票选项');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const actionKey = topicPollVoteActionKey(topicKey(actionTopic), poll);
      const submit = async (isCurrent?: () => boolean) => {
        await executeMutation(actionTopic, {
          intent: checking ? 'verify' : 'write',
          actionKey,
          busy: true,
          decision: { action: 'vote', poll, targetPresent: checking || optionIds.length > 0 },
          trace,
          isCurrent,
          task: async (ticket, delivery) => {
            const result = await (async () => {
              if (actionTopic.source === 'nodeseek') {
                return writeNodeSeekPoll({
                  dispatchState: delivery.dispatchState,
                  kind: 'vote',
                  poll,
                  key: actionKey,
                  request: checking ? undefined : nodeSeekTopicActions.vote({ optionIds }),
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
                  return { confirmedPoll: current, checked: true, refreshFailed: false };
                }
                let confirmedPoll: TopicPoll | undefined;
                await runLinuxDoRequest({ type: 'vote', ...target, optionIds }, trace, ticket, {
                  interactionReceipt: {
                    delivery,
                    accepts: (receipt) => {
                      confirmedPoll = discourseVoteReceipt(receipt, { ...target, pollId: poll.id, optionIds });
                      return Boolean(confirmedPoll);
                    }
                  }
                });
                return { confirmedPoll, checked: false, refreshFailed: false };
              }
              if (checking) {
                if (!authenticatedReadAt(readGateway.getReadPlan('yaohuo', 'topic'), ticket.sessionEpoch))
                  throw new Error('登录状态暂时无法确认，请稍后核对');
                const fresh = await readGateway.getTopic({
                  source: 'yaohuo',
                  id: actionTopic.id,
                  topic: actionTopic
                });
                assertWritableTicket(ticket);
                const current =
                  fresh.source === 'yaohuo' && fresh.id === actionTopic.id && poll.id
                    ? fresh.polls?.find((item) => item.id === poll.id)
                    : undefined;
                if (!current?.voted || (current.viewerId && ticket.identityKey !== 'yaohuo:' + current.viewerId))
                  throw new Error('妖火尚未确认投票结果，请稍后核对，勿重复提交。');
                return { confirmedPoll: current, checked: true, refreshFailed: false };
              }
              try {
                await runYaohuoRequest(
                  yaohuoTopicActions.vote({
                    topicId: actionTopic.id,
                    classId: actionTopic.categoryId,
                    voteIds: optionIds
                  }),
                  trace,
                  ticket,
                  { delivery }
                );
              } catch (error) {
                const receipt = writeDeliveryOutcome(delivery, error);
                if (receipt === 'uncertain') {
                  notify('投票结果待核对。再次点击可读取原站状态。');
                  throw new TopicWriteFailure(receipt, unconfirmedWriteFailure(error, '投票结果待核对'));
                } else if (error instanceof HandledMutationError && error.outcome === 'failure') notify(error.message);
                throw new TopicWriteFailure(receipt, error);
              }
              await rememberYaohuoChoice(ticket.identityKey, actionTopic.id, poll, optionIds).catch(() =>
                notify('投票已提交，本机未能保存所选项。')
              );
              return { confirmedPoll: undefined, checked: false, refreshFailed: false };
            })();
            return {
              receipt: result.checked ? 'checked' : 'confirmed',
              refresh: result.refreshFailed ? 'failed' : undefined,
              applyResult: () => {
                applyPollResult({
                  actionKey,
                  actionTopic,
                  confirmedPoll: result.confirmedPoll,
                  optionIds,
                  poll
                });
              },
              successMessage: (sync) =>
                sync === 'refresh-failed'
                  ? '提交成功但结果刷新失败，请手动刷新。'
                  : result.checked
                    ? '已核对原站投票状态'
                    : '投票已提交'
            };
          }
        });
      };
      if (actionTopic.source !== 'nodeseek') {
        await submit();
        return;
      }
      if (!ownsActionVisit()) {
        finishDiagnosticTrace(trace, 'canceled', { source: 'nodeseek', reason: 'canceled' });
        return;
      }
      if (checking) return submit(ownsActionVisit);
      confirmTopicAction(
        actionDialogSignal(),
        '确认提交投票？',
        '提交后不可修改。',
        '提交',
        () => void submit(ownsActionVisit),
        () => finishDiagnosticTrace(trace, 'canceled', { source: actionTopic.source, reason: 'canceled' })
      );
    },
    [
      applyPollResult,
      assertWritableTicket,
      actionDialogSignal,
      executeMutation,
      ownsActionVisit,
      decisionFor,
      notify,
      runLinuxDoRequest,
      runYaohuoRequest,
      readGateway,

      writeNodeSeekPoll,
      actionTopic
    ]
  );
  const lockNodeSeekPoll = useCallback(
    async (poll: TopicPoll) => {
      const trace = beginDiagnosticTrace('topic', 'manage-poll', {
        ...(actionTopic ? { source: actionTopic.source } : {})
      });
      if (actionTopic?.source !== 'nodeseek' || !poll.id) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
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
      if (!ownsActionVisit()) {
        finishDiagnosticTrace(trace, 'canceled', { source: 'nodeseek', reason: 'canceled' });
        return;
      }
      const checking = initialDecision.reason === 'verify';
      const actionKey = topicPollLockActionKey(topicKey(actionTopic), poll);
      const submit = async () => {
        await executeMutation(actionTopic, {
          intent: checking ? 'verify' : 'write',
          actionKey,
          busy: true,
          decision: { action: 'manage-poll', poll },
          trace,
          isCurrent: ownsActionVisit,
          task: async (ticket, delivery) => {
            const result = await writeNodeSeekPoll({
              dispatchState: delivery.dispatchState,
              kind: 'lock',
              poll,
              key: actionKey,
              request: checking ? undefined : nodeSeekTopicActions.lockPoll({ pollId }),
              trace,
              ticket,
              isCurrent: ownsActionVisit
            });
            return {
              receipt: result.checked ? 'checked' : 'confirmed',
              refresh: result.refreshFailed ? 'failed' : undefined,
              applyResult: () => {
                applyPollResult({
                  actionKey,
                  actionTopic,
                  confirmedPoll: result.confirmedPoll,
                  optionIds: [],
                  poll
                });
              },
              successMessage: (sync) =>
                sync === 'refresh-failed'
                  ? '锁定成功但结果刷新失败，请手动刷新。'
                  : result.checked
                    ? '已核对原站锁定状态'
                    : '投票已锁定'
            };
          }
        });
      };
      if (checking) return submit();
      confirmTopicAction(
        actionDialogSignal(),
        '锁定投票？',
        '锁定后普通作者无法重新开启，且不能继续投票。',
        '锁定',
        () => void submit(),
        () => finishDiagnosticTrace(trace, 'canceled', { source: 'nodeseek', reason: 'canceled' })
      );
    },
    [
      actionDialogSignal,
      applyPollResult,
      decisionFor,
      executeMutation,
      ownsActionVisit,
      notify,
      writeNodeSeekPoll,
      actionTopic
    ]
  );
  return { votePoll, lockNodeSeekPoll };
}
