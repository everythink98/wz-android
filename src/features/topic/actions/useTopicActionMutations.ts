import { useCallback, useMemo } from 'react';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import type { Topic } from '@/domain/forum/models';
import { topicKey } from '@/domain/forum/entityKeys';
import { isSessionSource } from '@/domain/forum/sourceCatalog';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { forumWrites, type ForumWrites } from '@/forum/forumWrites';
import { forumMutationKeys } from '@/platform/query/serverState';
import { forumSessionFailure } from '@/sources/sessionFailure';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { TopicSessionController } from '../useTopicSessionController';
import type { ReplyWindow } from '../model/replyPagination';
import { replyEditTargetIsCurrent, STALE_REPLY_EDIT_MESSAGE } from './replyTarget';
import { siteBookmarkNeedsRead, topicActionKey } from './actionHelpers';
import {
  topicActionDecisionMessage,
  type TopicActionDecisionFor,
  type TopicActionDecisionRequest,
  type TopicActionDecision
} from './topicActionDecision';
import {
  HandledMutationError,
  TopicWriteFailure,
  mutationFailure,
  writeDeliveryOutcome,
  type TopicWriteDelivery
} from './topicActionDelivery';
import type {
  CompletedMutation,
  MutationInput,
  MutationCompletion,
  TopicActionsRuntime,
  TopicActionScope,
  TopicMutationResult,
  TopicWriteControls
} from './topicActionRuntime';

type Controls = Pick<TopicActionsRuntime, 'notify' | 'ensureWritableSession' | 'showLinuxDoVerification'> &
  Pick<
    TopicWriteControls,
    | 'assertWritableTicket'
    | 'currentWritableTicket'
    | 'actionPhase'
    | 'ownsActionVisit'
    | 'writeTarget'
    | 'reportAccountError'
  > & {
    actionTopic: TopicActionScope['actionTopic'];
    baseDecisionFor: TopicActionDecisionFor;
    detachReplyEdit: TopicSessionController['commands']['composer']['detachEdit'];
    currentViewRef: { readonly current: Pick<TopicActionsRuntime, 'topicReplies'> };
  };
type QueueEntry = { key: string; busy: boolean; upload: boolean; current: () => boolean };

async function settleView(
  result: MutationCompletion,
  ownsSession: () => boolean,
  ownsPage: () => boolean
): Promise<CompletedMutation['sync']> {
  if (!ownsSession()) return 'skipped';
  try {
    await result.applyResult?.();
    if (!result.refresh) return 'applied';
    if (!ownsPage()) return 'skipped';
    if (result.refresh === 'failed') return 'refresh-failed';
    const refreshed = await result.refresh();
    return refreshed === 'completed' ? 'applied' : refreshed === 'stale' ? 'skipped' : 'refresh-failed';
  } catch {
    return 'refresh-failed';
  }
}

export function useTopicActionMutations(controls: Controls) {
  const client = useQueryClient();
  const messages = useCommittedRef(controls.notify);
  const { actionTopic, actionPhase, baseDecisionFor, detachReplyEdit, ownsActionVisit } = controls;
  const scope = topicKey(actionTopic);
  const mutationKey = useMemo(
    () => forumMutationKeys.topic(actionTopic.source, actionTopic.id),
    [actionTopic.source, actionTopic.id]
  );
  const entries = useMutationState({
    filters: { mutationKey, exact: true, status: 'pending' },
    select: (mutation) => mutation.state.variables as QueueEntry
  });
  const pending = entries.filter((entry) => entry?.current?.());
  const isActionReserved = useCallback(
    (key: string) => {
      return !!client.isMutating({
        mutationKey,
        exact: true,
        predicate: (mutation) => {
          const entry = mutation.state.variables as QueueEntry | undefined;
          return entry?.key === key && entry.current();
        }
      });
    },
    [client, mutationKey]
  );

  const decisionFor = useCallback(
    (request: TopicActionDecisionRequest, live?: ForumWrites): TopicActionDecision => {
      const key = topicActionKey(actionTopic, request);
      const phase = key && actionPhase(key, live, request.action === 'vote' ? request.poll : undefined);
      const checking =
        phase === 'awaiting-read' ||
        phase === 'accepted' ||
        (request.action === 'bookmark' && siteBookmarkNeedsRead(actionTopic));
      const openingLookup = request.action === 'bookmark' && actionTopic.pendingOpening?.target.source === 'yaohuo';
      const decision = baseDecisionFor({
        ...request,
        ...(checking ? { alreadyComplete: false, objectAllowed: true } : {}),
        pending:
          openingLookup ||
          (request.pending ??
            (phase === 'sending' ||
              (!!key && entries.some((entry) => entry?.key === scope + ':' + key && entry.current()))))
      });
      return checking && decision.allowed
        ? { allowed: true, reason: 'verify', ...(phase === 'accepted' && { voteAccepted: true }) }
        : decision;
    },
    [actionPhase, actionTopic, baseDecisionFor, entries, scope]
  );
  const decisionForRef = useCommittedRef(decisionFor);
  const assertCurrentReplyEdit = useCallback<TopicActionScope['assertCurrentReplyEdit']>(
    (target, ticket, source, topicId, repliesKey, serverConfirmed) => {
      const cached = client.getQueryData<ReplyWindow>(repliesKey);
      if (replyEditTargetIsCurrent(target, ticket, source, topicId, cached)) return;
      if (ownsActionVisit()) messages.current(STALE_REPLY_EDIT_MESSAGE);
      detachReplyEdit(target);
      throw new HandledMutationError(STALE_REPLY_EDIT_MESSAGE, 'blocked', 'permission_denied', serverConfirmed);
    },
    [client, detachReplyEdit, messages, ownsActionVisit]
  );

  const {
    currentWritableTicket,
    reportAccountError,
    currentViewRef,
    ensureWritableSession,
    assertWritableTicket,
    writeTarget
  } = controls;
  const executeMutation = useCallback(
    async (topic: Topic, input: MutationInput): Promise<TopicMutationResult> => {
      const { trace, decision, actionKey } = input;
      const { source, id: topicId } = topic;
      const replyTarget = input.editTarget ?? decision.reply;

      const key = scope + ':' + actionKey;
      let ticket: WritableSessionTicket | undefined;
      const ownsSession = () => !ticket || currentWritableTicket(ticket);
      const ownsPage = () => ownsSession() && (input.isCurrent ?? ownsActionVisit)();
      const delivery: TopicWriteDelivery = { dispatchState: { mayHaveSent: false } };
      function stale(confirmed: boolean) {
        finishDiagnosticTrace(trace, 'stale', {
          source,
          reason: 'stale',
          ...(confirmed ? { serverConfirmed: true } : {})
        });
      }
      function failed(caught: unknown, trackedSession?: ForumWrites): TopicMutationResult {
        const error = caught instanceof TopicWriteFailure ? caught.original : caught;
        const receipt = writeDeliveryOutcome(delivery, caught);
        if (
          receipt === 'uncertain' &&
          input.intent === 'write' &&
          trackedSession?.active &&
          !trackedSession.interactions.snapshot().has(actionKey)
        ) {
          trackedSession.interactions.mark(actionKey, input.postVote);
        }
        const failure = mutationFailure(error);
        const page = ownsPage() ? 'current' : 'stale';
        const accountError = forumSessionFailure(error);
        if (ticket && ownsSession() && accountError) reportAccountError(error, ticket, trace, ownsPage);
        if (failure.outcome === 'canceled') finishDiagnosticTrace(trace, 'canceled', { source, reason: 'canceled' });
        else if (page === 'stale' || failure.outcome === 'stale')
          stale(receipt === 'confirmed' || failure.serverConfirmed);
        else {
          if (input.postVote && receipt === 'uncertain' && !accountError) {
            messages.current('投票结果待核对');
          } else if (!(error instanceof HandledMutationError) && accountError !== 'verification-required') {
            messages.current(accountError === 'http-401' ? '登录已失效' : failure.message);
          }
          finishDiagnosticTrace(trace, failure.outcome, { source, reason: failure.reason });
        }
        if (receipt === 'confirmed') return { page, receipt, sync: 'skipped' };
        if (receipt === 'not-sent' && failure.outcome === 'canceled') return { page, receipt, reason: 'canceled' };
        return { page, receipt };
      }
      function guard(live?: ForumWrites) {
        if (!ownsPage()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
        const commentId = replyTarget?.commentId;
        const reply = commentId
          ? (currentViewRef.current.topicReplies.find((r) => r.commentId === commentId) ?? decision.reply)
          : decision.reply;
        const check = decisionForRef.current({ ...decision, reply, actionKey, pending: false }, live);
        if (!check.allowed || (check.reason === 'verify') !== (input.intent === 'verify')) {
          const message = topicActionDecisionMessage(check) || '操作状态已变化，请刷新后重试';
          messages.current(message);
          throw new HandledMutationError(message, 'blocked', 'permission_denied');
        }
      }

      async function perform(): Promise<TopicMutationResult> {
        if (!isSessionSource(source)) throw new HandledMutationError('当前来源不支持此操作', 'blocked', 'unsupported');
        guard();
        ticket = await ensureWritableSession(source);
        assertWritableTicket(ticket);
        const { action } = decision;
        const keys = writeTarget(topic, ticket, replyTarget?.floor);
        const track = !input.reservation && (action === 'bookmark' || action === 'vote' || action === 'like');
        const session = forumWrites(client, ticket);
        if (track) await client.cancelQueries({ queryKey: keys.detailKey, exact: true });
        assertWritableTicket(ticket);
        if (input.editTarget) assertCurrentReplyEdit(input.editTarget, ticket, source, topicId, keys.repliesKey);
        guard(session);
        const previous = session.interactions.snapshot().get(actionKey);
        let result: MutationCompletion;
        try {
          result = await input.task(ticket, delivery, keys);
        } catch (error) {
          return failed(error, track ? session : undefined);
        }
        const sync = await settleView(result, ownsSession, ownsPage);
        if (track && ownsSession()) {
          if (sync === 'refresh-failed') {
            const vote = previous?.kind === 'vote' ? previous : input.postVote;
            session.interactions.mark(actionKey, vote ? { ...vote, accepted: true } : previous);
          } else if (previous) session.interactions.confirm(actionKey, previous);
        }
        const { receipt, successMessage } = result;
        const confirmed = receipt !== 'checked';
        if (!ownsPage()) {
          stale(confirmed);
          return { receipt, sync, page: 'stale' };
        }
        const message =
          typeof successMessage === 'function'
            ? successMessage(sync)
            : sync === 'refresh-failed'
              ? confirmed
                ? '操作已提交，请刷新核对，勿重复提交'
                : '本机状态未更新，请刷新核对'
              : successMessage;
        if (message) messages.current(message);
        finishDiagnosticTrace(trace, sync === 'refresh-failed' ? 'partial' : 'success', {
          source,
          ...(sync === 'refresh-failed' ? { reason: 'refresh_failed' } : {})
        });
        return { receipt, sync, page: 'current' };
      }
      if (!ownsPage() || isActionReserved(key)) {
        finishDiagnosticTrace(trace, 'blocked', { source, reason: 'busy' });
        return { receipt: 'not-sent', page: ownsPage() ? 'current' : 'stale' };
      }
      // Query 的排队记录也是入口状态。只提交按钮需要的标识，正文不进入变量和结果。
      const entry: QueueEntry = { key, busy: input.busy, upload: decision.action === 'upload', current: ownsSession };
      return client
        .getMutationCache()
        .build(client, {
          mutationKey,
          scope: { id: scope },
          retry: false,
          gcTime: 0,
          networkMode: 'always',
          mutationFn: () => perform().catch(failed)
        })
        .execute(entry);
    },
    [
      client,
      scope,
      mutationKey,
      ownsActionVisit,
      currentWritableTicket,
      reportAccountError,
      currentViewRef,
      ensureWritableSession,
      assertWritableTicket,
      writeTarget,
      decisionForRef,
      assertCurrentReplyEdit,
      isActionReserved,
      messages
    ]
  );
  return {
    decisionFor,
    decisionForRef,
    assertCurrentReplyEdit,
    executeMutation,
    isActionReserved,
    writeBusy: pending.some((entry) => entry.busy),
    replyImageUploading: pending.some((entry) => entry.upload)
  };
}
