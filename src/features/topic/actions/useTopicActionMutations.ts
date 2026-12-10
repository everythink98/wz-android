import { replyKey } from '@/domain/forum/feed';
import type { TopicDetail, TopicPoll } from '@/domain/forum/models';
import { isDiscourseSource, isSessionSource } from '@/domain/forum/sourceCatalog';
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
import { currentTopicActionTopic, topicPollVoteActionKey, yaohuoFavoriteActionKey } from './actionHelpers';
import { type TopicActionDecisionFor, topicActionDecisionMessage } from './topicActionDecision';
import { HandledMutationError, isRawUnauthorized, mutationFailure } from './topicActionDelivery';
import type {
  MutationCompletion,
  MutationInput,
  MutationVariables,
  ReplyCache,
  TopicActionsRuntime,
  TopicWriteControls
} from './topicActionRuntime';
import { replyEditTargetIsCurrent, STALE_REPLY_EDIT_MESSAGE } from './topicReplyWriteCache';

type TopicActionMutationRuntime = Pick<
  TopicActionsRuntime,
  'topicDetail' | 'notify' | 'ensureWritableSession' | 'showLinuxDoVerification'
> &
  Pick<
    TopicWriteControls,
    'currentWritableTicket' | 'needsActionCheck' | 'captureConfirmation' | 'cacheKeys' | 'reportAccountError'
  > & {
    selectedTopic: TopicSessionController['state']['selectedTopic'];
    baseDecisionFor: TopicActionDecisionFor;
    detachReplyEdit: TopicSessionController['commands']['composer']['detachEdit'];
    currentViewRef: { readonly current: Pick<TopicActionsRuntime, 'topicDetail' | 'topicReplies'> };
  };

export function useTopicActionMutations({
  topicDetail,
  selectedTopic,
  baseDecisionFor,
  needsActionCheck,
  captureConfirmation,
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
  const detail = currentTopicActionTopic(topicDetail, selectedTopic);
  const pendingActionReservationsRef = useRef(new Set<string>());

  const mutationSource = detail?.source || 'nodeseek';

  const mutationTopicId = detail?.id || 'global';

  const mutationKey = useMemo(
    () => forumMutationKeys.topic(mutationSource, mutationTopicId),
    [mutationSource, mutationTopicId]
  );

  const mutationScope = `forum:${mutationSource}:topic:${mutationTopicId}`;

  const { mutateAsync } = useMutation<MutationCompletion, unknown, MutationVariables>({
    mutationKey,
    scope: { id: mutationScope },
    mutationFn: async (variables) => {
      if (variables.isCurrent?.() === false) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
      const decision = baseDecisionFor(variables.decision);
      if (!decision.allowed) {
        throw new HandledMutationError(
          topicActionDecisionMessage(decision),
          'blocked',
          decision.reason === 'identity-pending' ? 'identity_pending' : 'permission_denied'
        );
      }
      if (!currentWritableTicket(variables.ticket)) {
        throw new HandledMutationError('登录状态已变化，请重试', 'stale', 'stale');
      }
      await Promise.all([
        queryClient.cancelQueries({ queryKey: variables.detailKey, exact: true }),
        ...variables.replyKeys.map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true }))
      ]);
      if (variables.isCurrent?.() === false) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
      if (!currentWritableTicket(variables.ticket)) {
        throw new HandledMutationError('登录状态已变化，请重试', 'stale', 'stale');
      }
      if (
        variables.editTarget &&
        !replyEditTargetIsCurrent(
          variables.editTarget,
          variables.ticket,
          variables.source,
          variables.topicId,
          queryClient.getQueryData<ReplyCache>(variables.repliesKey)
        )
      ) {
        detachReplyEdit(variables.editTarget);
        notify(STALE_REPLY_EDIT_MESSAGE);
        throw new HandledMutationError(STALE_REPLY_EDIT_MESSAGE, 'blocked', 'permission_denied');
      }
      const rollbackOptimistic = variables.applyOptimistic?.(variables);
      markDiagnosticStage(variables.trace, 'apply', {
        source: variables.source,
        state: variables.applyOptimistic ? 'optimistic' : 'pending',
        localApplied: Boolean(variables.applyOptimistic)
      });
      try {
        if (!currentWritableTicket(variables.ticket)) {
          throw new HandledMutationError('登录状态已变化，请重试', 'stale', 'stale');
        }
        return await variables.task(variables.ticket);
      } catch (error) {
        const failure = mutationFailure(error);
        if (rollbackOptimistic && !failure.serverConfirmed) {
          rollbackOptimistic();
          markDiagnosticStage(variables.trace, 'rollback', { source: variables.source, state: 'local' });
        }
        if (isRawUnauthorized(error) && currentWritableTicket(variables.ticket) && variables.isCurrent?.() !== false) {
          const message = errorMessage(error);
          notify(message);
          reportAccountError(error, variables.ticket, variables.trace);
          throw new HandledMutationError(message, 'failure', 'login_required');
        }
        if (
          variables.source === 'linuxdo' &&
          errorRequiresAccountRecheck(error) &&
          currentWritableTicket(variables.ticket) &&
          variables.isCurrent?.() !== false
        ) {
          reportAccountError(error, variables.ticket, variables.trace);
        }
        throw error;
      }
    },
    onSuccess: async (completion, variables) => {
      if (!currentWritableTicket(variables.ticket) || variables.isCurrent?.() === false) {
        finishDiagnosticTrace(variables.trace, 'stale', {
          source: variables.source,
          reason: 'stale',
          serverConfirmed: true
        });
        return;
      }
      await completion.applyResult?.(variables);
      const refreshed =
        currentWritableTicket(variables.ticket) && variables.isCurrent?.() !== false
          ? await completion.afterSuccess?.(variables)
          : undefined;
      if (!currentWritableTicket(variables.ticket) || variables.isCurrent?.() === false) {
        finishDiagnosticTrace(variables.trace, 'stale', {
          source: variables.source,
          reason: 'stale',
          serverConfirmed: true
        });
        return;
      }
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
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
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
              ? actionTopic.source === 'yaohuo'
                ? yaohuoFavoriteActionKey(topicKey(actionTopic))
                : topicActionStateKey({
                    topicKey: topicKey(actionTopic),
                    targetId: actionTopic.id,
                    action: actionTopic.source === 'nodeseek' ? 'collection' : 'bookmark'
                  })
              : undefined);
      const discourseBookmarkIncomplete =
        request.action === 'bookmark' &&
        isDiscourseSource(actionTopic?.source) &&
        ((actionTopic as TopicDetail).bookmarked === undefined ||
          ((actionTopic as TopicDetail).bookmarked === true && !(actionTopic as TopicDetail).bookmarkId));
      const verify =
        Boolean(actionKey && needsActionCheck(actionKey)) ||
        discourseBookmarkIncomplete ||
        (request.action === 'bookmark' &&
          actionTopic?.source === 'yaohuo' &&
          (actionTopic as TopicDetail).bookmarked === undefined);
      const decision = baseDecisionFor({
        ...request,
        ...(verify ? { alreadyComplete: false, objectAllowed: true } : {}),
        pending:
          request.pending === true ||
          Boolean(actionKey && pendingVariables.some((variables) => variables?.actionKey === actionKey))
      });
      return verify && decision.allowed ? { allowed: true, reason: 'verify' } : decision;
    },
    [baseDecisionFor, needsActionCheck, pendingVariables, selectedTopic, topicDetail]
  );

  const decisionForRef = useCommittedRef(decisionFor);

  const executeMutation = useCallback(
    async (actionTopic: TopicDetail, variables: MutationInput) => {
      const ownsConfirmation = captureConfirmation();
      if (variables.isCurrent?.() === false) {
        finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
        return false;
      }
      const reservationKey = `${actionTopic.source}:${actionTopic.id}:${variables.actionKey}`;
      const duplicate = queryClient
        .getMutationCache()
        .getAll()
        .some((entry) => {
          const pending = entry.state.variables as MutationVariables | undefined;
          return (
            entry.state.status === 'pending' &&
            pending?.actionKey === variables.actionKey &&
            pending.source === actionTopic.source &&
            pending.topicId === actionTopic.id
          );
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
          const currentPoll =
            currentTopic?.polls?.find(matchesPoll) ??
            currentReplies.flatMap((item) => item.polls ?? []).find(matchesPoll);
          if (currentPoll) request = { ...request, poll: currentPoll };
        }
      }
      const decision = decisionForRef.current({
        ...request,
        pending: duplicate || pendingActionReservationsRef.current.has(reservationKey)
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
      pendingActionReservationsRef.current.add(reservationKey);
      let ticket: WritableSessionTicket | undefined;
      try {
        if (!isSessionSource(actionTopic.source)) {
          throw new WritableSessionBlockedError('当前来源不支持写操作', 'login_required');
        }
        ticket = await ensureWritableSession(actionTopic.source);
        const keys = cacheKeys(actionTopic, ticket, variables.editTarget?.floor);
        if (variables.isCurrent?.() === false) {
          finishDiagnosticTrace(variables.trace, 'canceled', { source: actionTopic.source, reason: 'canceled' });
          return false;
        }
        if (variables.editTarget) {
          if (
            !replyEditTargetIsCurrent(
              variables.editTarget,
              ticket,
              actionTopic.source,
              actionTopic.id,
              queryClient.getQueryData<ReplyCache>(keys.repliesKey)
            )
          ) {
            detachReplyEdit(variables.editTarget);
            notify(STALE_REPLY_EDIT_MESSAGE);
            finishDiagnosticTrace(variables.trace, 'blocked', {
              source: actionTopic.source,
              reason: 'permission_denied'
            });
            return false;
          }
        }
        await mutateAsync({
          ...variables,
          ...keys,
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
        const verificationCurrent = () => ownsConfirmation() && variables.isCurrent?.() !== false;
        const current =
          (!ticket || currentWritableTicket(ticket)) &&
          variables.isCurrent?.() !== false &&
          (!challenge || verificationCurrent());
        if (current && challenge)
          showLinuxDoVerification(failure.message, { kind: 'website', isCurrent: verificationCurrent });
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
      captureConfirmation,
      decisionForRef,
      detachReplyEdit,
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
    executeMutation,
    isActionReserved,
    writeBusy: pendingVariables.some((variables) => variables?.busy !== false),
    replyImageUploading: pendingVariables.some((variables) => variables?.decision.action === 'upload')
  };
}
