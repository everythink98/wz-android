import { replyKey } from '@/domain/forum/feed';
import type { Topic, TopicPoll } from '@/domain/forum/models';
import { isSessionSource } from '@/domain/forum/sourceCatalog';
import { topicActionStateKey } from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/reader/readerData';
import { type WritableSessionTicket, WritableSessionBlockedError } from '@/domain/session/writableSessionGate';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { forumMutationKeys } from '@/platform/query/serverState';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef } from 'react';
import type { TopicSessionController } from '../useTopicSessionController';
import { siteBookmarkActionKey, siteBookmarkNeedsRead, topicPollVoteActionKey } from './actionHelpers';
import { type TopicActionDecisionFor, topicActionDecisionMessage } from './topicActionDecision';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import { HandledMutationError, mutationFailure } from './topicActionDelivery';
import type {
  MutationCompletion,
  MutationInput,
  MutationVariables,
  ReplyCache,
  TopicActionContext,
  TopicActionsRuntime,
  TopicWriteControls
} from './topicActionRuntime';
import { replyEditTargetIsCurrent, STALE_REPLY_EDIT_MESSAGE } from './topicReplyWriteCache';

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
    actionTopic: TopicActionContext['actionTopic'];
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

  const assertCurrentReplyEdit = useCallback<TopicActionContext['assertCurrentReplyEdit']>(
    (target, ticket, source, topicId, repliesKey, serverConfirmed = false) => {
      if (replyEditTargetIsCurrent(target, ticket, source, topicId, queryClient.getQueryData<ReplyCache>(repliesKey)))
        return;
      detachReplyEdit(target);
      notify(STALE_REPLY_EDIT_MESSAGE);
      throw new HandledMutationError(STALE_REPLY_EDIT_MESSAGE, 'blocked', 'permission_denied', serverConfirmed);
    },
    [detachReplyEdit, notify, queryClient]
  );

  const { mutateAsync } = useMutation<MutationCompletion, unknown, ScheduledMutation>({
    mutationKey,
    scope: { id: mutationScope },
    mutationFn: async (variables) => {
      if (!variables.canStart()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
      const decision = baseDecisionFor(variables.decision);
      if (!decision.allowed) {
        throw new HandledMutationError(
          topicActionDecisionMessage(decision),
          'blocked',
          decision.reason === 'identity-pending' ? 'identity_pending' : 'permission_denied'
        );
      }
      assertWritableTicket(variables.ticket);
      await Promise.all([
        queryClient.cancelQueries({ queryKey: variables.detailKey, exact: true }),
        ...variables.replyKeys.map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true }))
      ]);
      if (!variables.canStart()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
      assertWritableTicket(variables.ticket);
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
      try {
        assertWritableTicket(variables.ticket);
        return await variables.task(variables.ticket);
      } catch (error) {
        const failure = mutationFailure(error);
        if (rollbackOptimistic && !failure.serverConfirmed) {
          rollbackOptimistic();
          markDiagnosticStage(variables.trace, 'rollback', { source: variables.source, state: 'local' });
        }
        const current = currentWritableTicket(variables.ticket) && variables.isCurrent?.() !== false;
        if (current && isRawUnauthorized(error)) {
          const message = errorMessage(error);
          notify(message);
          reportAccountError(error, variables.ticket, variables.trace);
          throw new HandledMutationError(message, 'failure', 'login_required');
        }
        if (variables.source === 'linuxdo' && errorRequiresAccountRecheck(error) && current) {
          reportAccountError(error, variables.ticket, variables.trace);
        }
        throw error;
      }
    },
    onSuccess: async (completion, variables) => {
      const isCurrent = () => currentWritableTicket(variables.ticket) && variables.isCurrent?.() !== false;
      const finishStale = () =>
        finishDiagnosticTrace(variables.trace, 'stale', {
          source: variables.source,
          reason: 'stale',
          serverConfirmed: true
        });
      if (!isCurrent()) return finishStale();
      await completion.applyResult?.(variables);
      const refreshed = isCurrent() ? await completion.afterSuccess?.(variables) : undefined;
      if (!isCurrent()) return finishStale();
      const message =
        typeof completion.successMessage === 'function'
          ? completion.successMessage(refreshed)
          : completion.successMessage;
      if (message) notify(message);
      finishDiagnosticTrace(variables.trace, refreshed === false ? 'partial' : 'success', {
        source: variables.source,
        serverConfirmed: true,
        ...(refreshed === false ? { reason: 'refresh_failed' } : {})
      });
    }
  });

  const pendingVariables = useMutationState<MutationVariables>({
    filters: { mutationKey, status: 'pending' },
    select: (entry) => entry.state.variables as MutationVariables
  });

  const decisionFor = useCallback<TopicActionDecisionFor>(
    (request) => {
      const target = request.target || request.reply;
      const postInteraction =
        request.interaction || (request.action === 'like' || request.action === 'boost' ? request.action : undefined);
      const actionKey =
        request.actionKey ||
        (actionTopic && postInteraction && target?.commentId
          ? topicActionStateKey({
              topicKey: topicKey(actionTopic),
              targetId: target.commentId,
              action: postInteraction
            })
          : actionTopic && request.action === 'vote' && request.poll
            ? topicPollVoteActionKey(topicKey(actionTopic), request.poll)
            : actionTopic && request.action === 'bookmark'
              ? siteBookmarkActionKey(actionTopic)
              : undefined);
      const verify =
        Boolean(actionKey && needsActionCheck(actionKey)) ||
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

  const executeMutation = useCallback(
    async (actionTopic: Topic, variables: MutationInput) => {
      const canStart = () => ownsActionVisit() && variables.isCurrent?.() !== false;
      if (variables.isCurrent?.() === false) {
        finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
        return false;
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
        const reply = request.action === 'delete' ? request.reply : undefined;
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
      const decision = decisionForRef.current({
        ...request,
        pending:
          request.pending === true || Boolean(duplicate) || pendingActionReservationsRef.current.has(reservationKey)
      });
      if (!decision.allowed) {
        const message = topicActionDecisionMessage(decision);
        if (message) notify(message);
        finishDiagnosticTrace(variables.trace, 'blocked', {
          source: actionTopic.source,
          reason: normalizeDiagnosticReason({ reason: decision.reason })
        });
        return false;
      }
      if (!canStart()) {
        finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
        return false;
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
          return false;
        }
        const keys = cacheKeys(actionTopic, ticket, variables.editTarget?.floor);
        if (variables.editTarget)
          assertCurrentReplyEdit(variables.editTarget, ticket, actionTopic.source, actionTopic.id, keys.repliesKey);
        await mutateAsync({
          ...variables,
          ...keys,
          canStart,
          decision: request,
          ticket,
          source: actionTopic.source,
          topicId: actionTopic.id
        });
        return true;
      } catch (error) {
        const challenge = isLinuxDoCloudflareError(error);
        const failure = mutationFailure(
          error,
          challenge || error instanceof WritableSessionBlockedError ? 'blocked' : 'failure'
        );
        const current =
          (!ticket || currentWritableTicket(ticket)) && variables.isCurrent?.() !== false && (!challenge || canStart());
        if (current && challenge) showLinuxDoVerification(failure.message, { kind: 'website', isCurrent: canStart });
        else if (current && failure.outcome !== 'canceled' && !(error instanceof HandledMutationError))
          notify(failure.message);
        const outcome = current || failure.outcome === 'canceled' ? failure.outcome : 'stale';
        finishDiagnosticTrace(variables.trace, outcome, {
          source: actionTopic.source,
          reason: outcome === 'stale' ? 'stale' : challenge ? 'verification_required' : failure.reason,
          ...(failure.serverConfirmed ? { serverConfirmed: true } : {})
        });
        return false;
      } finally {
        pendingActionReservationsRef.current.delete(reservationKey);
      }
    },
    [
      cacheKeys,
      ownsActionVisit,
      decisionForRef,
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
