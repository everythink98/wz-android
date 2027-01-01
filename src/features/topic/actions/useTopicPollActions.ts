import { pollSelectionBaseline } from '@/domain/forum/topicPollDisplay';
import { replyKey } from '@/domain/forum/feed';
import type { TopicDetail, TopicPoll } from '@/domain/forum/models';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { beginDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import { forumWrites, pendingPostVote, type ForumWrites } from '@/forum/forumWrites';
import { reconcileNodeSeekPoll, reconcilePostVote } from '@/forum/topicViews';
import { rememberYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';
import { nodeSeekTopicActions, yaohuoTopicActions } from '@/sources/topicActionGateway';
import { discourseVoteReadback, fetchNodeSeekVoteInfo, isConfirmedNodeSeekAction } from '@/sources/topicInteractions';
import { mergedReplyPages, type ReplyWindow } from '../model/replyPagination';
import type { ReplyViewKeys } from '../model/topicReplyViews';
import {
  topicPollLockActionKey,
  topicPollVoteActionKey,
  nodeSeekVoteMatches,
  nodeSeekVoteResult
} from './actionHelpers';
import { confirmTopicAction } from './topicActionConfirmation';
import { topicActionDecisionMessage } from './topicActionDecision';
import { writeDeliveryOutcome, TopicWriteFailure, type TopicWriteDelivery } from './topicActionDelivery';
import type {
  MutationCompletion,
  TopicMutationTools,
  TopicActionsRuntime,
  TopicWriteControls,
  TopicActionScope
} from './topicActionRuntime';
import type { SiteActionRequests } from './useTopicSiteRequests';

type Tools = TopicMutationTools &
  SiteActionRequests &
  Pick<TopicActionsRuntime, 'getNodeSeekUserAgent' | 'readGateway'> &
  Pick<TopicWriteControls, 'assertWritableTicket' | 'reject401Fetcher' | 'reportAccountError' | 'ownsActionVisit'> &
  Pick<TopicActionScope, 'actionTopic' | 'actionDialogSignal' | 'decisionFor' | 'currentViewRef'> & {
    writes: ForumWrites | undefined;
  };
type Attempt = {
  poll: TopicPoll;
  optionIds: string[];
  key: string;
  verify: boolean;
  trace: DiagnosticTrace;
  replyId?: string;
  lock: boolean;
};
const pending = '投票结果待核对，请先核对原站状态';

function checkTarget(tools: Tools, ticket: WritableSessionTicket, attempt: Attempt) {
  const { replyId, poll, lock, optionIds } = attempt;
  const { currentViewRef, actionTopic, queryClient } = tools;
  const { detailKey, repliesKey } = tools.writeTarget(actionTopic, ticket);
  const view = currentViewRef.current;
  const window = queryClient.getQueryData<ReplyWindow>(repliesKey);
  const opening = queryClient.getQueryData<TopicDetail>(detailKey);
  const discourse = actionTopic.source === 'linuxdo';
  const locate = (polls?: TopicPoll[]) =>
    polls?.find((p) => (discourse ? topicPollVoteActionKey(actionTopic, p) === attempt.key : p.id === poll.id));
  const inReply = replyId || (discourse && !locate(view.topicDetail?.polls));
  const findReply = (items: typeof view.topicReplies) =>
    locate(
      items.find((reply) => (replyId ? replyKey(reply) === replyId : String(reply.commentId) === poll.postId))?.polls
    );
  const visible = inReply ? findReply(view.topicReplies) : locate(view.topicDetail?.polls);
  const cached = inReply
    ? window
      ? findReply(mergedReplyPages(window))
      : visible
    : opening
      ? locate(opening.polls)
      : visible;
  function valid(current?: TopicPoll) {
    if (!current || current.closed || current.readonly) return false;
    if (discourse) return !current.voted && pollSelectionBaseline(current) === pollSelectionBaseline(poll);
    return lock
      ? !!current.ownerId && current.ownerId === poll.ownerId && ticket.identityKey === 'nodeseek:' + current.ownerId
      : nodeSeekVoteMatches(poll, current, optionIds);
  }
  if (!tools.ownsActionVisit() || !valid(visible) || !valid(cached)) throw new Error('投票或选项已变化，请重新核对');
}

// 票号是整个 NodeSeek 会话中的唯一目标。界面离场只终止未发出的操作。
async function nodeSeek(
  tools: Tools,
  ticket: WritableSessionTicket,
  delivery: TopicWriteDelivery,
  attempt: Attempt
): Promise<MutationCompletion> {
  const { writes, queryClient, assertWritableTicket } = tools;
  const { poll, optionIds, lock, trace, key, verify } = attempt;
  const pollId = poll.id;
  const kind = lock ? 'lock' : 'vote';
  if (!pollId || !writes?.active || forumWrites(queryClient, ticket) !== writes) throw new Error('投票状态已变化');
  const submission = writes.beginPoll(key, verify);
  if (!submission) throw new Error('投票状态已变化');
  let needsCheck = verify;
  const assertOwner = () => {
    assertWritableTicket(ticket);
    if (!submission.current()) throw new Error('账号状态已变化');
  };
  try {
    let accepted = false;
    if (!verify) {
      const beforeSend = () => {
        assertOwner();
        checkTarget(tools, ticket, attempt);
      };
      beforeSend();
      const request = lock ? nodeSeekTopicActions.lockPoll({ pollId }) : nodeSeekTopicActions.vote({ optionIds });
      try {
        const response = await tools.runNodeSeekRequest(request, trace, ticket, {
          beforeSend,
          dispatchState: delivery.dispatchState
        });
        accepted = isConfirmedNodeSeekAction(response);
        if (!accepted) throw new TopicWriteFailure('uncertain', new Error(pending));
      } catch (error) {
        needsCheck = writeDeliveryOutcome(delivery, error) === 'uncertain';
        if (!needsCheck || isRawUnauthorized(error)) throw error;
      }
      needsCheck = true;
    }

    assertOwner();
    let read: TopicPoll | undefined;
    try {
      read = await fetchNodeSeekVoteInfo({
        pollId,
        userAgent: tools.getNodeSeekUserAgent(),
        fetcher: tools.reject401Fetcher
      });
    } catch (error) {
      tools.reportAccountError(error, ticket, trace, tools.ownsActionVisit);
    }
    assertOwner();
    if (!read || read.id !== pollId || !(lock ? read.closed : read.voted)) {
      if (!accepted) throw new TopicWriteFailure('uncertain', new Error(pending));
      reconcileNodeSeekPoll(queryClient, ticket, { kind, pollId, optionIds });
      return {
        receipt: 'confirmed',
        refresh: 'failed',
        successMessage: () => (lock ? '锁定' : '提交') + '成功但结果刷新失败，请手动刷新。'
      };
    }
    reconcileNodeSeekPoll(queryClient, ticket, { kind, pollId, poll: read });
    needsCheck = false;
    if (lock) return { receipt: verify ? 'checked' : 'confirmed', successMessage: '投票已锁定' };
    const result = nodeSeekVoteResult(read, optionIds);
    return { receipt: result.receipt, successMessage: result.message };
  } finally {
    submission.finish(needsCheck);
  }
}

async function voteInPost(
  tools: Tools,
  ticket: WritableSessionTicket,
  delivery: TopicWriteDelivery,
  attempt: Attempt,
  keys: ReplyViewKeys
): Promise<MutationCompletion> {
  const { actionTopic: topic, queryClient, writes } = tools;
  const { poll, optionIds, trace, verify, key } = attempt;
  const { source, id: topicId } = topic;
  const previous = verify ? pendingPostVote(writes?.interactions.snapshot(), key, topicId, poll) : undefined;
  if (verify && !previous) throw new Error('投票状态已变化');
  const { id: pollId, postId, name: pollName } = previous?.check ?? poll;
  let confirmedPoll: TopicPoll | undefined;
  let successMessage = verify ? '原站显示已投' : '投票已提交';
  if (source === 'linuxdo') {
    if (!postId || !pollName) throw new Error('投票目标不完整');
    if (previous) {
      const post = await tools.runLinuxDoRequest({ type: 'get-post', postId }, trace, ticket);
      confirmedPoll = discourseVoteReadback(post, { topicId, postId, pollName });
      if (pollId && pollId !== pollName && confirmedPoll?.id !== pollId) {
        if (
          confirmedPoll?.id &&
          confirmedPoll.id !== pollName &&
          confirmedPoll.id === poll.id &&
          confirmedPoll.voted === false &&
          writes?.active &&
          writes.interactions.snapshot().get(previous.key) === previous.check
        ) {
          writes.interactions.mark(previous.key, { ...previous.check, replacedBy: poll.id });
          throw new TopicWriteFailure('uncertain', new Error('原投票已更换，请重新选择'));
        }
        throw new TopicWriteFailure('uncertain', new Error(pending));
      }
      if (previous.key !== key || !confirmedPoll) throw new TopicWriteFailure('uncertain', new Error(pending));
      if (confirmedPoll.voted === false) {
        if (previous.check.accepted) throw new TopicWriteFailure('confirmed', new Error('已投票，结果暂未更新'));
        return { receipt: 'checked', successMessage: '原站显示未投，请重新选择' };
      }
    } else {
      const receipt = await tools.runLinuxDoRequest(
        { type: 'vote', postId, pollName, pollId, optionIds },
        trace,
        ticket,
        { delivery, beforeSend: () => checkTarget(tools, ticket, attempt) }
      );
      confirmedPoll = receipt.poll;
    }
  } else if (source === 'yaohuo') {
    const matchesViewer = (target: TopicPoll) => !target.viewerId || ticket.identityKey === 'yaohuo:' + target.viewerId;
    if (!pollId || !matchesViewer(poll)) throw new Error('投票身份不符，请刷新后核对');
    if (verify) {
      const current = await tools.readGateway.getTopic({ source, id: topicId, topic, deferTopicExtras: true });
      if (current.source === source && current.id === topicId)
        confirmedPoll = current.polls?.find((p) => p.id === pollId);
      if (!confirmedPoll?.voted || !matchesViewer(confirmedPoll)) {
        if (previous?.check.accepted) throw new TopicWriteFailure('confirmed', new Error('已投票，结果暂未更新'));
        throw new TopicWriteFailure('uncertain', new Error(pending));
      }
    } else {
      await tools.runYaohuoRequest(
        yaohuoTopicActions.vote({ topicId, classId: topic.categoryId, voteIds: optionIds }),
        trace,
        ticket,
        { delivery }
      );
      try {
        await rememberYaohuoChoice(ticket.identityKey, topicId, poll, optionIds);
      } catch {
        successMessage = '投票已提交，本机未能保存所选项。';
      }
    }
  } else throw new Error('当前站点不支持投票');
  return {
    receipt: verify ? 'checked' : 'confirmed',
    successMessage: (sync) => (sync === 'refresh-failed' ? '已投票，结果暂未更新' : successMessage),
    applyResult() {
      reconcilePostVote(
        queryClient,
        { ...keys, source, actionKey: key },
        {
          target: poll,
          optionIds,
          confirmedPoll,
          ...(source === 'yaohuo' && { yaohuo: { topicId, identityKey: ticket.identityKey } })
        }
      );
      // An evicted entry or a replacement card can make a successful projection a no-op.
      const hasVote = (item?: { polls?: TopicPoll[] }) =>
        item?.polls?.some(
          (card) =>
            card.voted &&
            topicPollVoteActionKey(topic, card) === key &&
            (!card.viewerId || ticket.identityKey === 'yaohuo:' + card.viewerId)
        );
      const opening = queryClient.getQueryData<TopicDetail>(keys.detailKey);
      if (hasVote(opening) || opening?.replies.some(hasVote)) return;
      const replies = queryClient.getQueryData<ReplyWindow>(keys.repliesKey);
      if (!replies?.pages.some((page) => page.items.some(hasVote))) throw new Error('投票结果暂未更新');
    }
  };
}

export function useTopicPollActions(tools: Tools) {
  const { actionTopic: topic, executeMutation, decisionFor, notify } = tools;
  async function request(poll: TopicPoll, selection: string[], lock: boolean, replyId?: string) {
    const key = lock ? topicPollLockActionKey(poll) : topicPollVoteActionKey(topic, poll);
    const decision = { action: lock ? ('manage-poll' as const) : ('vote' as const), poll, actionKey: key };
    const available = decisionFor(decision);
    if (!available.allowed) return notify(topicActionDecisionMessage(available));
    const verify = available.reason === 'verify';
    const optionIds = verify ? [] : selection.slice();
    const shared = topic.source === 'nodeseek';
    if (
      !verify &&
      !lock &&
      (!optionIds.length || optionIds.some((id) => !poll.options.some((option) => option.id === id)))
    )
      return notify('请选择投票选项');
    async function submit() {
      if (!tools.ownsActionVisit()) return;
      const trace = beginDiagnosticTrace('topic', 'interaction', { source: topic.source });
      const attempt = { key, trace, verify, optionIds, poll, lock, replyId };
      await executeMutation(topic, {
        actionKey: key,
        decision,
        trace,
        busy: true,
        intent: verify ? 'verify' : 'write',
        reservation: shared ? 'session' : undefined,
        postVote:
          !shared && !verify
            ? {
                kind: 'vote',
                topicId: topic.id,
                id: poll.id,
                postId: poll.postId,
                name: poll.name,
                optionIds,
                accepted: false
              }
            : undefined,
        task: (ticket, delivery, keys) =>
          shared ? nodeSeek(tools, ticket, delivery, attempt) : voteInPost(tools, ticket, delivery, attempt, keys)
      });
    }
    if (!shared || verify) return submit();
    if (!poll.id || (!lock && !nodeSeekVoteMatches(poll, poll, optionIds))) return notify('投票选项已变化，请重新选择');
    const caption = lock ? '锁定' : '提交';
    const labels = poll.options.filter((choice) => optionIds.includes(choice.id)).map((choice) => choice.label);
    confirmTopicAction(
      tools.actionDialogSignal(),
      '确认' + caption + '投票',
      lock ? '锁定后将不能继续投票，确定锁定？' : '选择「' + labels.join('、') + '」后无法撤销，确定提交？',
      caption,
      () => {
        void submit();
      },
      undefined,
      'destructive'
    );
  }
  return {
    votePoll: (poll: TopicPoll, choices: string[], replyId?: string) => request(poll, choices, false, replyId),
    lockNodeSeekPoll: (poll: TopicPoll, replyId?: string) => request(poll, [], true, replyId)
  };
}
