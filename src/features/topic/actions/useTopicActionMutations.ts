import { replyKey } from '@/domain/forum/feed';
import type { Topic, TopicPoll } from '@/domain/forum/models';
import { isSessionSource } from '@/domain/forum/sourceCatalog';
import { topicActionStateKey } from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/reader/readerData';
import { type WritableSessionTicket, WritableSessionBlockedError } from '@/domain/session/writableSessionGate';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { forumWrites } from '@/platform/query/forumWrites';
import { forumMutationKeys } from '@/platform/query/serverState';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef } from 'react';
import type { TopicSessionController } from '../useTopicSessionController';
import {
  siteBookmarkActionKey,
  siteBookmarkNeedsRead,
  topicPollLockActionKey,
  topicPollVoteActionKey
} from './actionHelpers';
import {
  type TopicActionDecision,
  type TopicActionDecisionFor,
  type TopicActionDecisionRequest,
  topicActionDecisionMessage
} from './topicActionDecision';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import {
  HandledMutationError,
  mutationFailure,
  TopicWriteFailure,
  type TopicWriteDelivery,
  writeDeliveryOutcome
} from './topicActionDelivery';
import type {
  CompletedMutation,
  MutationCompletion,
  TopicMutationResult,
  MutationInput,
  MutationVariables,
  TopicActionScope,
  TopicActionsRuntime,
  TopicWriteControls
} from './topicActionRuntime';
import type { ReplyWindow } from '../model/replyPagination';
import { cancelTopicReads } from '../model/topicReplyViews';
import { replyEditTargetIsCurrent, STALE_REPLY_EDIT_MESSAGE } from './replyTarget';

// Admission ends once the task starts. Receipts from dispatched writes still need reconciliation after blur.
type ScheduledMutation = MutationVariables & { canStart: () => boolean };

type TopicActionMutationRuntime = Pick<
  TopicActionsRuntime,
  'notify' | 'ensureWritableSession' | 'showLinuxDoVerification'
> &
  Pick<
    TopicWriteControls,
    | 'assertWritableTicket'
    | 'currentWritableTicket'
    | 'needsActionCheck'
    | 'ownsActionVisit'
    | 'cacheKeys'
    | 'reportAccountError'
  > & {
    actionTopic: TopicActionScope['actionTopic'];
    baseDecisionFor: TopicActionDecisionFor;
    detachReplyEdit: TopicSessionController['commands']['composer']['detachEdit'];
    currentViewRef: { readonly current: Pick<TopicActionsRuntime, 'topicDetail' | 'topicReplies'> };
  };

export function useTopicActionMutations({
  actionTopic,
  assertWritableTicket,
  baseDecisionFor,
  needsActionCheck,
  ownsActionVisit,
  cacheKeys,
  currentViewRef,
  detachReplyEdit,
  currentWritableTicket,
  ensureWritableSession,
  reportAccountError,
  showLinuxDoVerification,
  notify
}: TopicActionMutationRuntime) {
  const queryClient = useQueryClient();
  const pendingActionReservationsRef = useRef(new Set<string>());

  const mutationSource = actionTopic?.source || 'nodeseek';
  const mutationTopicId = actionTopic?.id || 'global';

  const mutationKey = useMemo(
    () => forumMutationKeys.topic(mutationSource, mutationTopicId),
    [mutationSource, mutationTopicId]
  );

  const mutationScope = `forum:${mutationSource}:topic:${mutationTopicId}`;

  const assertCurrentReplyEdit = useCallback<TopicActionScope['assertCurrentReplyEdit']>(
    (target, ticket, source, topicId, repliesKey, serverConfirmed = false) => {
      if (replyEditTargetIsCurrent(target, ticket, source, topicId, queryClient.getQueryData<ReplyWindow>(repliesKey)))
        return;
      detachReplyEdit(target);
      notify(STALE_REPLY_EDIT_MESSAGE);
      throw new HandledMutationError(STALE_REPLY_EDIT_MESSAGE, 'blocked', 'permission_denied', serverConfirmed);
    },
    [detachReplyEdit, notify, queryClient]
  );

  const pendingVariables = useMutationState<MutationVariables>({
    filters: { mutationKey, status: 'pending' },
    select: (entry) => entry.state.variables as MutationVariables
  });

  const decisionFor = useCallback(
    (request: TopicActionDecisionRequest, liveCheck?: boolean): TopicActionDecision => {
      const target = request.target || request.reply;
      const postInteraction =
        request.interaction || (request.action === 'like' || request.action === 'boost' ? request.action : undefined);
      let actionKey = request.actionKey;
      if (!actionKey && actionTopic) {
        const key = topicKey(actionTopic);
        if (postInteraction && target?.commentId)
          actionKey = topicActionStateKey({ topicKey: key, targetId: target.commentId, action: postInteraction });
        else if (request.action === 'vote' && request.poll) actionKey = topicPollVoteActionKey(key, request.poll);
        else if (request.action === 'manage-poll' && request.poll)
          actionKey = topicPollLockActionKey(key, request.poll);
        else if (request.action === 'bookmark') actionKey = siteBookmarkActionKey(actionTopic);
      }
      const verify =
        (liveCheck ?? Boolean(actionKey && needsActionCheck(actionKey))) ||
        (request.action === 'bookmark' && siteBookmarkNeedsRead(actionTopic));
      const decision = baseDecisionFor({
        ...request,
        ...(verify ? { alreadyComplete: false, objectAllowed: true } : {}),
        pending:
          request.pending ?? Boolean(actionKey && pendingVariables.some((entry) => entry?.actionKey === actionKey))
      });
      return verify && decision.allowed ? { allowed: true, reason: 'verify' } : decision;
    },
    [actionTopic, baseDecisionFor, needsActionCheck, pendingVariables]
  );

  const decisionForRef = useCommittedRef(decisionFor);

  // A pending check permits a read, never a write that was prepared by an older dialog.
  const decideIntent = useCallback(
    (input: MutationInput, pending: boolean, liveCheck?: boolean): TopicActionDecision => {
      const decision = decisionForRef.current({ ...input.decision, actionKey: input.actionKey, pending }, liveCheck);
      if (!decision.allowed || (decision.reason === 'verify') === (input.intent === 'verify')) return decision;
      return { allowed: false, reason: input.intent === 'write' ? 'verify' : 'already-complete' };
    },
    [decisionForRef]
  );

  const { mutateAsync } = useMutation<CompletedMutation, unknown, ScheduledMutation>({
    mutationKey,
    scope: { id: mutationScope },
    mutationFn: async (variables) => {
      if (!variables.canStart()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
      assertWritableTicket(variables.ticket);
      // Replies reconciled at publication can leave other routes' reads in flight.
      const mergesReplyReads =
        variables.decision.action === 'delete-reply' || (variables.source === 'linuxdo' && variables.editTarget);
      if (!mergesReplyReads) await cancelTopicReads(queryClient, variables);
      if (!variables.canStart()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
      assertWritableTicket(variables.ticket);
      // While the task was queued, another visit may have created or settled the check before React committed.
      const session = forumWrites(queryClient, variables.ticket);
      const { actionKey, intent } = variables;
      const check = session.interactions.snapshot().get(actionKey);
      const awaitingCheck = Boolean(check || session.polls.get(actionKey)?.phase === 'awaiting-read');
      const decision = decideIntent(variables, false, awaitingCheck);
      if (!decision.allowed)
        throw new HandledMutationError(
          topicActionDecisionMessage(decision),
          'blocked',
          decision.reason === 'identity-pending' ? 'identity_pending' : 'permission_denied'
        );
      const topicCheck =
        variables.source !== 'nodeseek' &&
        (variables.decision.action === 'vote' || variables.decision.action === 'bookmark');
      if (variables.editTarget)
        assertCurrentReplyEdit(
          variables.editTarget,
          variables.ticket,
          variables.source,
          variables.topicId,
          variables.repliesKey
        );
      const rollbackOptimistic = variables.applyOptimistic?.(variables);
      markDiagnosticStage(variables.trace, 'apply', {
        source: variables.source,
        state: variables.applyOptimistic ? 'optimistic' : 'pending',
        localApplied: Boolean(variables.applyOptimistic)
      });
      // Only the write transport marks dispatch. Setup, pickers and readbacks share no write evidence.
      const delivery: TopicWriteDelivery = { dispatchState: { mayHaveSent: false } };
      let completion: MutationCompletion;
      try {
        assertWritableTicket(variables.ticket);
        completion = await variables.task(variables.ticket, delivery);
      } catch (caught) {
        const failure =
          caught instanceof TopicWriteFailure
            ? caught
            : new TopicWriteFailure(writeDeliveryOutcome(delivery, caught), caught);
        if (topicCheck && intent === 'write' && failure.receipt === 'uncertain' && session.active)
          session.interactions.mark(actionKey);
        const error = failure.original;
        if (rollbackOptimistic && failure.receipt !== 'confirmed') {
          rollbackOptimistic();
          markDiagnosticStage(variables.trace, 'rollback', { source: variables.source, state: 'local' });
        }
        if (isRawUnauthorized(error)) {
          const message = errorMessage(error);
          if (variables.canStart()) notify(message);
          reportAccountError(error, variables.ticket, variables.trace);
          throw new TopicWriteFailure(failure.receipt, new HandledMutationError(message, 'failure', 'login_required'));
        }
        if (variables.source === 'linuxdo' && errorRequiresAccountRecheck(error)) {
          reportAccountError(error, variables.ticket, variables.trace);
        }
        throw failure;
      }

      // A server receipt is final. Keep reconciliation inside the serialized operation, outside the rollback path.
      const { receipt } = completion;
      const serverConfirmed = receipt !== 'checked';
      const isCurrent = () => currentWritableTicket(variables.ticket) && variables.isCurrent?.() !== false;
      const finishStale = (sync: CompletedMutation['sync']): CompletedMutation => {
        finishDiagnosticTrace(variables.trace, 'stale', {
          source: variables.source,
          reason: 'stale',
          serverConfirmed
        });
        return { receipt, sync, page: 'stale' };
      };
      let sync: CompletedMutation['sync'] = 'applied';
      try {
        if (currentWritableTicket(variables.ticket)) completion.reconcileCache?.();
        if (!isCurrent()) return finishStale('skipped');
        if (topicCheck && receipt === 'checked' && check !== session.interactions.snapshot().get(actionKey))
          return finishStale('skipped');
        await completion.applyResult?.(variables);
        if (topicCheck && receipt === 'checked') session.interactions.confirm(actionKey, check);
        if (!isCurrent()) return finishStale('skipped');
        if (completion.refresh) {
          const outcome = completion.refresh === 'failed' ? 'failed' : await completion.refresh(variables);
          if (outcome === 'stale') sync = 'skipped';
          else if (outcome !== 'completed') sync = 'refresh-failed';
        }
      } catch {
        sync = 'refresh-failed';
      }
      if (!isCurrent() || !variables.canStart()) return finishStale(sync);
      const message =
        typeof completion.successMessage === 'function'
          ? completion.successMessage(sync)
          : sync === 'refresh-failed'
            ? serverConfirmed
              ? '操作已提交，请刷新核对，勿重复提交'
              : '本机状态未更新，请刷新核对'
            : completion.successMessage;
      if (message) notify(message);
      finishDiagnosticTrace(variables.trace, sync === 'refresh-failed' ? 'partial' : 'success', {
        source: variables.source,
        serverConfirmed,
        ...(sync === 'refresh-failed' ? { reason: 'refresh_failed' } : {})
      });
      return { receipt, sync, page: variables.canStart() ? 'current' : 'stale' };
    }
  });

  const executeMutation = useCallback(
    async (actionTopic: Topic, variables: MutationInput): Promise<TopicMutationResult> => {
      const canStart = () => ownsActionVisit() && variables.isCurrent?.() !== false;
      if (variables.isCurrent?.() === false) {
        finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
        return { receipt: 'not-sent', page: canStart() ? 'current' : 'stale' };
      }
      const reservationKey = `${actionTopic.source}:${actionTopic.id}:${variables.actionKey}`;
      const duplicate = queryClient.getMutationCache().find({
        mutationKey: forumMutationKeys.topic(actionTopic.source, actionTopic.id),
        status: 'pending',
        predicate: (entry) =>
          (entry.state.variables as MutationVariables | undefined)?.actionKey === variables.actionKey
      });
      let request = variables.decision;
      if (variables.isCurrent) {
        const { topicDetail: currentTopic, topicReplies: currentReplies } = currentViewRef.current;
        const reply = request.action === 'delete-reply' ? request.reply : undefined;
        const poll = actionTopic.source === 'nodeseek' ? request.poll : undefined;
        if (reply) {
          const key = replyKey(reply);
          const currentReply = currentReplies.find((item) => replyKey(item) === key);
          if (currentReply) request = { ...request, reply: currentReply };
        } else if (poll?.id) {
          const matchesPoll = (item: TopicPoll) => item.id === poll.id;
          let currentPoll = currentTopic?.polls?.find(matchesPoll);
          if (!currentPoll) {
            for (const reply of currentReplies) {
              currentPoll = reply.polls?.find(matchesPoll);
              if (currentPoll) break;
            }
          }
          if (currentPoll) request = { ...request, poll: currentPoll };
        }
      }
      const decision = decideIntent(
        { ...variables, decision: request },
        request.pending === true || Boolean(duplicate) || pendingActionReservationsRef.current.has(reservationKey)
      );
      if (!decision.allowed) {
        const message = topicActionDecisionMessage(decision);
        if (message) notify(message);
        finishDiagnosticTrace(variables.trace, 'blocked', {
          source: actionTopic.source,
          reason: normalizeDiagnosticReason({ reason: decision.reason })
        });
        return { receipt: 'not-sent', page: canStart() ? 'current' : 'stale' };
      }
      if (!canStart()) {
        finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
        return { receipt: 'not-sent', page: canStart() ? 'current' : 'stale' };
      }
      pendingActionReservationsRef.current.add(reservationKey);
      let ticket: WritableSessionTicket | undefined;
      try {
        if (!isSessionSource(actionTopic.source)) {
          throw new WritableSessionBlockedError('当前来源不支持写操作', 'login_required');
        }
        ticket = await ensureWritableSession(actionTopic.source);
        if (!canStart()) {
          finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
          return { receipt: 'not-sent', page: canStart() ? 'current' : 'stale' };
        }
        const keys = cacheKeys(actionTopic, ticket, variables.editTarget?.floor);
        if (variables.editTarget)
          assertCurrentReplyEdit(variables.editTarget, ticket, actionTopic.source, actionTopic.id, keys.repliesKey);
        return await mutateAsync({
          ...variables,
          ...keys,
          canStart,
          decision: request,
          ticket,
          source: actionTopic.source,
          topicId: actionTopic.id
        });
      } catch (caught) {
        // Only the dispatched task can carry a receipt. Admission and session checks precede it.
        const receipt = caught instanceof TopicWriteFailure ? caught.receipt : 'not-sent';
        const error = caught instanceof TopicWriteFailure ? caught.original : caught;
        const challenge = isLinuxDoCloudflareError(error);
        const failure = mutationFailure(
          error,
          challenge || error instanceof WritableSessionBlockedError ? 'blocked' : 'failure'
        );
        const current = (!ticket || currentWritableTicket(ticket)) && canStart();
        if (current && challenge) showLinuxDoVerification(failure.message, { kind: 'website', isCurrent: canStart });
        else if (current && failure.outcome !== 'canceled' && !(error instanceof HandledMutationError))
          notify(failure.message);
        const outcome = current || failure.outcome === 'canceled' ? failure.outcome : 'stale';
        finishDiagnosticTrace(variables.trace, outcome, {
          source: actionTopic.source,
          reason: outcome === 'stale' ? 'stale' : challenge ? 'verification_required' : failure.reason,
          ...(receipt === 'confirmed' ? { serverConfirmed: true } : {})
        });
        const page = current && outcome !== 'stale' ? 'current' : 'stale';
        if (receipt === 'not-sent' && failure.outcome === 'canceled') return { receipt, page, reason: 'canceled' };
        return receipt === 'confirmed' ? { receipt, sync: 'skipped', page } : { receipt, page };
      } finally {
        pendingActionReservationsRef.current.delete(reservationKey);
      }
    },
    [
      cacheKeys,
      ownsActionVisit,
      decideIntent,
      assertCurrentReplyEdit,
      ensureWritableSession,
      mutateAsync,
      notify,
      currentViewRef,
      queryClient,
      currentWritableTicket,
      showLinuxDoVerification
    ]
  );
  const isActionReserved = useCallback((key: string) => pendingActionReservationsRef.current.has(key), []);
  return {
    decisionFor,
    decisionForRef,
    assertCurrentReplyEdit,
    executeMutation,
    isActionReserved,
    writeBusy: pendingVariables.some((variables) => variables?.busy !== false),
    replyImageUploading: pendingVariables.some((variables) => variables?.decision.action === 'upload')
  };
}
