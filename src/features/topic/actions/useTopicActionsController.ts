import {
  readDiscoursePolicyWriteBlock,
  recordDiscoursePolicyReceipt,
  selectDiscoursePolicyWriteBlock,
  useDiscoursePolicyState
} from '@/platform/query/discoursePolicyCache';
import { fetchLinuxDoPollCapabilities } from '@/sources/composerGateway';
import { useDiscoursePolicyOperation } from '@/ui/hooks/useDiscoursePolicyOperation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { Alert } from 'react-native';
import { nodeSeekInteractionCheckKey, nodeSeekInteractionChecks } from './nodeSeekInteractionChecks';
import { useDiscoursePostActions } from './useDiscoursePostActions';
import { useTopicEditorTools } from './useTopicEditorTools';
import { useTopicInteractions } from './useTopicInteractions';
import { useTopicReplyMedia } from './useTopicReplyMedia';
import { useTopicSiteRequests, type TopicWriteContext } from './useTopicSiteRequests';
import { useTopicStardust } from './useTopicStardust';

import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { canToggleDiscourseLike } from '@/domain/forum/discourseReactions';
import type { Topic } from '@/domain/forum/models';
import { isDiscourseSource, isSessionSource } from '@/domain/forum/sourceCatalog';
import { topicKey } from '@/domain/reader/readerData';
import { nodeSeekUserIdForSession, siteSessionIdentityKey } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { type DiagnosticTrace, normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import {
  rejectUnauthorizedResponse,
  RequestCanceledError,
  withFetchGuard,
  withRequestBeforeSend
} from '@/platform/network/request';
import { markQueryStale } from '@/platform/query/queryEntry';
import {
  forumQueryKeys,
  forumReplyWindowKeys,
  forumWriteReceiptKeys,
  linuxDoPollCapabilitiesQuery,
  useWriteReceiptData
} from '@/platform/query/serverState';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import { setLinuxDoPolicyAcceptance } from '@/sources/topicInteractions';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { ReplyRefreshCommand } from '../model/types';
import { canEditNodeSeekReply, canSubmitReplyToTopic } from './actionHelpers';
import { decideTopicAction, type TopicActionDecisionFor, topicActionDecisionMessage } from './topicActionDecision';
import { HandledMutationError, isLoginRequiredError, isRawUnauthorized } from './topicActionDelivery';
import type { ActionCacheKeys, TopicActionsRuntime, TopicWriteControls } from './topicActionRuntime';
import { canDeleteTopicReply } from './topicReplyWriteCache';
import { useTopicActionMutations } from './useTopicActionMutations';
import { useTopicPollActions } from './useTopicPollActions';
import { useTopicReplyActions } from './useTopicReplyActions';

export function useTopicActionsController(runtime: TopicActionsRuntime) {
  const {
    active,
    isRouteFocused,
    sessionEpochs,
    linuxDoUserAgent,
    showLinuxDoVerification,
    ensureWritableSession,
    fetcher,
    isWritableSessionTicketCurrent,
    notify,
    onSessionExpired,
    requestAccountRecheck,
    readGateway,
    replyWindowOwner,
    refreshTopicReplies,
    refreshWholeTopic,
    siteSessionViewModels,
    topicDetail,
    topicReplies,
    topicSession
  } = runtime;
  const queryClient = useQueryClient();

  const sessionEpochsRef = useCommittedRef(sessionEpochs);
  const writableTicketCurrentRef = useCommittedRef(isWritableSessionTicketCurrent);
  const {
    state: { replyComposerIntent, replyOrder, selectedTopic },
    commands: { topic: topicCommands }
  } = topicSession;
  const replyOrderRef = useCommittedRef(replyOrder);
  const refreshTopicRepliesRef = useCommittedRef(refreshTopicReplies);
  const refreshWholeTopicRef = useCommittedRef(refreshWholeTopic);
  const replyComposerIntentRef = useCommittedRef(replyComposerIntent);
  const getReplyComposerIntent = useCallback(() => replyComposerIntentRef.current, [replyComposerIntentRef]);
  const currentWritableTicket = useCallback(
    (ticket: WritableSessionTicket) => writableTicketCurrentRef.current(ticket),
    [writableTicketCurrentRef]
  );
  const actionTopic = topicDetail || selectedTopic;
  const policyScope = `${actionTopic?.source}:${actionTopic?.id}:${sessionEpochs.linuxdo}:${siteSessionViewModels.linuxdo.currentUser?.id}`;
  const currentViewRef = useCommittedRef({ active, topicDetail, topicReplies, scope: policyScope });
  const actionSource = actionTopic?.source;
  const authenticatedFetcher = useMemo(
    () => (actionSource ? rejectUnauthorizedResponse(actionSource, fetcher) : fetcher),
    [actionSource, fetcher]
  );
  const reportAccountError = useCallback(
    (error: unknown, ticket: WritableSessionTicket | undefined, trace: DiagnosticTrace, ownsRoute?: () => boolean) => {
      if (!ticket || !currentViewRef.current.active || !writableTicketCurrentRef.current(ticket)) return;
      if (isRawUnauthorized(error)) onSessionExpired(ticket.source, ticket.sessionEpoch);
      else if (ticket.source === 'linuxdo') {
        if (errorRequiresAccountRecheck(error))
          requestAccountRecheck(ticket.source, ticket.sessionEpoch, trace.traceId);
        else if (isLinuxDoCloudflareError(error) && ownsRoute?.())
          showLinuxDoVerification(errorMessage(error), { kind: 'website', isCurrent: ownsRoute });
      }
    },
    [currentViewRef, writableTicketCurrentRef, onSessionExpired, requestAccountRecheck, showLinuxDoVerification]
  );
  const nodeSeekUserId = nodeSeekUserIdForSession(siteSessionViewModels.nodeseek);

  const confirmationSource = actionTopic && isSessionSource(actionTopic.source) ? actionTopic.source : undefined;
  const confirmationSession = confirmationSource ? siteSessionViewModels[confirmationSource] : undefined;
  const confirmationIdentity = confirmationSession?.canWrite ? siteSessionIdentityKey(confirmationSession) : undefined;
  const confirmationEpoch = confirmationSource ? sessionEpochs[confirmationSource] : undefined;
  const confirmationTopic = active && actionTopic ? topicKey(actionTopic) : undefined;
  const actionReceiptKey = useMemo(
    () =>
      confirmationSource && confirmationTopic && confirmationIdentity && confirmationEpoch !== undefined
        ? forumWriteReceiptKeys.topicActions(confirmationSource, {
            topicKey: confirmationTopic,
            identityKey: confirmationIdentity,
            sessionEpoch: confirmationEpoch
          })
        : null,
    [confirmationSource, confirmationTopic, confirmationIdentity, confirmationEpoch]
  );
  const unknownActions = useWriteReceiptData<Record<string, true>>(actionReceiptKey);
  const pendingNodeSeekChecks = useSyncExternalStore(
    nodeSeekInteractionChecks.subscribe,
    nodeSeekInteractionChecks.snapshot
  );
  const needsActionCheck = useCallback(
    (actionKey: string) =>
      confirmationSource === 'nodeseek'
        ? Boolean(
            confirmationIdentity &&
            pendingNodeSeekChecks.has(nodeSeekInteractionCheckKey(confirmationIdentity, actionKey))
          )
        : Boolean(
            unknownActions?.[actionKey] ||
            (actionReceiptKey && queryClient.getQueryData<Record<string, true>>(actionReceiptKey)?.[actionKey])
          ),
    [actionReceiptKey, confirmationIdentity, confirmationSource, pendingNodeSeekChecks, queryClient, unknownActions]
  );
  const setUnknownAction = useCallback(
    (actionKey: string, unknown: boolean) => {
      if (!actionReceiptKey) return;
      const previous = queryClient.getQueryData<Record<string, true>>(actionReceiptKey);
      if (unknown) {
        if (!previous?.[actionKey]) queryClient.setQueryData(actionReceiptKey, { ...previous, [actionKey]: true });
      } else if (previous?.[actionKey]) {
        const next = { ...previous };
        delete next[actionKey];
        if (Object.keys(next).length) queryClient.setQueryData(actionReceiptKey, next);
        else queryClient.removeQueries({ queryKey: actionReceiptKey, exact: true });
      }
    },
    [actionReceiptKey, queryClient]
  );
  const pollRulesQuery = linuxDoPollCapabilitiesQuery(confirmationIdentity, confirmationEpoch, async ({ signal }) => {
    const ticket = await ensureWritableSession('linuxdo');
    const trace = beginDiagnosticTrace('reply', 'load-poll-capabilities', { source: 'linuxdo' });
    const ownsRoute = captureConfirmation();
    const assertCurrent = () => {
      if (
        ticket.identityKey !== confirmationIdentity ||
        ticket.sessionEpoch !== confirmationEpoch ||
        !currentWritableTicket(ticket) ||
        signal.aborted
      )
        throw new RequestCanceledError();
    };
    try {
      assertCurrent();
      const rules = await fetchLinuxDoPollCapabilities({
        fetcher: withFetchGuard(withDiagnosticFetcher(trace, authenticatedFetcher), assertCurrent),
        expectedIdentityKey: ticket.identityKey,
        userAgent: linuxDoUserAgent(),
        signal
      });
      assertCurrent();
      finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', itemCount: rules.groups.length });
      return rules;
    } catch (error) {
      reportAccountError(error, ticket, trace, ownsRoute);
      finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', reason: normalizeDiagnosticReason(error) });
      throw error;
    }
  });
  const checkRestrictedVotes = useMemo(
    () =>
      active &&
      confirmationSource === 'linuxdo' &&
      Boolean(confirmationIdentity) &&
      (topicDetail?.polls?.some((poll) => poll.restrictedGroups?.length) ||
        topicReplies.some((reply) => reply.polls?.some((poll) => poll.restrictedGroups?.length))),
    [active, confirmationSource, confirmationIdentity, topicDetail?.polls, topicReplies]
  );
  const { data: pollRules } = useQuery({
    ...pollRulesQuery,
    enabled: checkRestrictedVotes,
    refetchOnMount: true
  });
  const confirmationOwner = useRef<{ topic: string; ticket: WritableSessionTicket } | null>(null);
  useLayoutEffect(() => {
    if (!confirmationTopic || !confirmationSource || !confirmationIdentity || confirmationEpoch === undefined) return;
    confirmationOwner.current = {
      topic: confirmationTopic,
      ticket: { source: confirmationSource, identityKey: confirmationIdentity, sessionEpoch: confirmationEpoch }
    };
    return () => {
      confirmationOwner.current = null;
    };
  }, [confirmationTopic, confirmationSource, confirmationIdentity, confirmationEpoch]);
  const captureConfirmation = useCallback(() => {
    const owner = confirmationOwner.current;
    return () =>
      Boolean(
        owner &&
        confirmationOwner.current === owner &&
        owner.topic === confirmationTopic &&
        owner.ticket.identityKey === confirmationIdentity &&
        owner.ticket.sessionEpoch === confirmationEpoch &&
        (!isRouteFocused || isRouteFocused()) &&
        currentWritableTicket(owner.ticket)
      );
  }, [confirmationTopic, confirmationIdentity, confirmationEpoch, currentWritableTicket, isRouteFocused]);

  const { policies, policyBusy, policyScopeRef } = useDiscoursePolicyOperation(policyScope);
  const policyIdentityKey = siteSessionIdentityKey(siteSessionViewModels.linuxdo);
  const policyAccount = useMemo(
    () => ({ identityKey: policyIdentityKey, sessionEpoch: sessionEpochs.linuxdo }),
    [policyIdentityKey, sessionEpochs.linuxdo]
  );
  const policyState = useDiscoursePolicyState(actionTopic?.source === 'linuxdo' ? policyAccount : undefined);
  const policySubmissions = useMemo(() => {
    const blocked: [string, NonNullable<ReturnType<typeof selectDiscoursePolicyWriteBlock>>][] = [];
    if (Object.keys(policyState).length) {
      const check = (policy?: DiscoursePostPolicy) => {
        if (!policy) return;
        const blocker = selectDiscoursePolicyWriteBlock(policyState, policy);
        if (blocker) blocked.push([policy.postId, blocker]);
      };
      check(topicDetail?.policy);
      for (const reply of topicReplies) check(reply.policy);
    }
    return Object.fromEntries(blocked);
  }, [policyState, topicDetail?.policy, topicReplies]);

  useLayoutEffect(() => {
    policies.cancel();
    return policies.cancel;
  }, [active, policyScope, siteSessionViewModels.linuxdo.canWrite, policies]);

  const baseDecisionFor = useCallback<TopicActionDecisionFor>(
    (request) => {
      const account =
        actionTopic && isSessionSource(actionTopic.source) ? siteSessionViewModels[actionTopic.source] : undefined;
      let objectAllowed = request.objectAllowed;
      let targetPresent = request.targetPresent;
      let alreadyComplete = request.alreadyComplete;
      const interactionTarget = request.target || request.reply;
      if (request.action === 'reply' || request.action === 'upload') {
        objectAllowed ??= Boolean(request.reply?.canEdit) || canSubmitReplyToTopic(actionTopic);
      } else if (request.action === 'edit') {
        objectAllowed ??=
          request.reply && actionTopic?.source === 'nodeseek'
            ? canEditNodeSeekReply(request.reply, nodeSeekUserId)
            : request.reply?.canEdit === true;
        targetPresent ??= Boolean(
          request.reply?.commentId && (request.reply.contentMarkdown || actionTopic?.source === 'linuxdo')
        );
      } else if (request.action === 'delete') {
        objectAllowed ??= canDeleteTopicReply(actionTopic?.source, request.reply, siteSessionViewModels.yaohuo);
        targetPresent ??= Boolean(request.reply?.commentId || request.reply?.deletePath || request.reply?.floor);
      } else if (request.action === 'like' && interactionTarget) {
        objectAllowed ??= isDiscourseSource(actionTopic?.source)
          ? !actionTopic?.archived && canToggleDiscourseLike(interactionTarget)
          : interactionTarget.canLike !== false;
        targetPresent ??= Boolean(interactionTarget.commentId);
        if (actionTopic?.source === 'nodeseek' && request.interaction) {
          const completedField = {
            upvote: 'upvoted',
            like: 'liked',
            dislike: 'disliked'
          }[request.interaction] as 'upvoted' | 'liked' | 'disliked';
          alreadyComplete ??= interactionTarget[completedField] === true;
        }
      } else if (request.action === 'boost' && interactionTarget) {
        objectAllowed ??=
          interactionTarget.siteExtension?.canBoost === true &&
          !('systemAction' in interactionTarget && interactionTarget.systemAction);
        targetPresent ??= Boolean(interactionTarget.commentId);
      } else if (request.action === 'vote') {
        const groups = request.poll?.restrictedGroups;
        objectAllowed ??=
          !request.poll?.closed &&
          (!groups?.length || Boolean(pollRules?.viewerGroups?.some((group) => groups.includes(group))));
        targetPresent ??= Boolean(request.poll);
        alreadyComplete ??= request.poll?.voted === true;
      } else if (request.action === 'manage-poll') {
        objectAllowed ??= Boolean(nodeSeekUserId && request.poll?.ownerId === String(nodeSeekUserId));
        targetPresent ??= Boolean(request.poll?.id);
        alreadyComplete ??= request.poll?.closed === true;
      }
      return decideTopicAction({
        account,
        action: request.action,
        alreadyComplete,
        objectAllowed,
        pending: request.pending,
        reply: request.reply,
        targetPresent,
        topic: actionTopic
      });
    },
    [actionTopic, nodeSeekUserId, pollRules, siteSessionViewModels]
  );

  const cacheKeys = useCallback(
    (topic: Topic, ticket?: WritableSessionTicket, quotedFloor?: number): ActionCacheKeys => {
      const scope = ticket
        ? { ...sessionEpochsRef.current, [ticket.source]: ticket.sessionEpoch }
        : sessionEpochsRef.current;
      const detailKey = forumQueryKeys.topic({
        expectPrivateMessage: selectedTopic?.isPrivateMessage,
        source: topic.source,
        topicId: topic.id,
        readPlanScope: readGateway.getReadPlan(topic.source, 'topic').cacheScope,
        scope
      });
      const repliesReadPlanScope = readGateway.getReadPlan(topic.source, 'replies').cacheScope;
      const replyKeys = forumReplyWindowKeys(queryClient, detailKey, repliesReadPlanScope);
      const owned = forumQueryKeys.replies(detailKey, replyOrderRef.current, repliesReadPlanScope, replyWindowOwner);
      const quotePlan = quotedFloor && topic.source === 'linuxdo' ? readGateway.getReadPlan('linuxdo', 'reply') : null;
      return {
        detailKey,
        replyKeys,
        repliesReadPlanScope,
        ...(quotedFloor && quotePlan?.state === 'ready' && quotePlan.lane === 'authenticated'
          ? {
              quotedReplyKey: forumQueryKeys.reply({
                postNumber: quotedFloor,
                readPlanScope: quotePlan.cacheScope,
                scope,
                source: topic.source,
                topicId: topic.id
              })
            }
          : {}),
        repliesKey: queryClient.getQueryData(owned)
          ? owned
          : forumQueryKeys.replies(detailKey, replyOrderRef.current, repliesReadPlanScope)
      };
    },
    [queryClient, readGateway, replyOrderRef, replyWindowOwner, selectedTopic?.isPrivateMessage, sessionEpochsRef]
  );
  const assertWritableTicket = useCallback(
    (ticket: WritableSessionTicket, serverConfirmed = false) => {
      if (!currentWritableTicket(ticket)) {
        throw new HandledMutationError('登录状态已变化，请重试', 'stale', 'stale', serverConfirmed);
      }
    },
    [currentWritableTicket]
  );

  const {
    decisionFor,
    decisionForRef,
    assertCurrentReplyEdit,
    executeMutation,
    isActionReserved,
    writeBusy,
    replyImageUploading
  } = useTopicActionMutations({
    actionTopic,
    assertWritableTicket,
    baseDecisionFor,
    needsActionCheck,
    captureConfirmation,
    cacheKeys,
    currentViewRef,
    detachReplyEdit: topicSession.commands.composer.detachEdit,
    currentWritableTicket,
    ensureWritableSession,
    reportAccountError,
    showLinuxDoVerification,
    notify
  });

  const actionBusy = policyBusy || writeBusy;
  const assertReplyNotEnded = useCallback(() => {
    const decision = decisionForRef.current({ action: 'reply' });
    if (['topic-ended', 'topic-closed', 'object-forbidden'].includes(decision.reason)) {
      throw new HandledMutationError(topicActionDecisionMessage(decision), 'blocked', 'permission_denied');
    }
  }, [decisionForRef]);

  const refreshRepliesAfterWrite = useCallback(
    async (topic: Topic, trace: DiagnosticTrace, command: ReplyRefreshCommand) => {
      if (!currentViewRef.current.active) {
        markDiagnosticStage(trace, 'apply', { source: topic.source, state: 'inactive-route' });
        return true;
      }
      if (topicCommands.getCurrentKey() !== topicKey(topic)) {
        const { detailKey, replyKeys } = cacheKeys(topic);
        replyKeys.forEach((queryKey) => {
          const { windowOwner } = queryKey.at(-1) as { windowOwner?: string };
          if (windowOwner) {
            markQueryStale(queryClient, queryKey);
          } else {
            queryClient.removeQueries({ queryKey, exact: true });
          }
        });
        queryClient.removeQueries({ queryKey: detailKey, exact: true });
        markDiagnosticStage(trace, 'apply', { source: topic.source, state: 'cache-removed' });
        return true;
      }
      const outcome = await refreshTopicRepliesRef.current(command, trace);
      return outcome === 'completed' || outcome === true;
    },
    [currentViewRef, cacheKeys, queryClient, refreshTopicRepliesRef, topicCommands]
  );

  const controls: TopicWriteControls = {
    assertWritableTicket,
    authenticatedFetcher,
    assertReplyNotEnded,
    cacheKeys,
    captureConfirmation,
    currentWritableTicket,
    executeMutation,
    getReplyComposerIntent,
    needsActionCheck,
    reportAccountError,
    setUnknownAction
  };
  const requests = useTopicSiteRequests(runtime, controls);
  const context: TopicWriteContext = {
    ...runtime,
    ...controls,
    ...requests,
    actionTopic,
    assertCurrentReplyEdit,
    scope: policyScope,
    currentViewRef,
    isActionReserved,
    queryClient,
    decisionFor,
    refreshRepliesAfterWrite
  };
  const discoursePosts = useDiscoursePostActions(context);
  const replyMedia = useTopicReplyMedia(context, actionBusy);
  const interactions = useTopicInteractions(context);
  const stardust = useTopicStardust(context);
  const editorTools = useTopicEditorTools(context);

  const loadLinuxDoPollCapabilities = () => queryClient.fetchQuery(pollRulesQuery);

  const setPolicyAcceptance = useCallback(
    async (policy: DiscoursePostPolicy, accepted: boolean) => {
      if (!currentViewRef.current.active || actionTopic?.source !== 'linuxdo' || policies.hasRequest()) return;
      const scope = policyScope;
      if (scope !== policyScopeRef.current) return;
      if (readDiscoursePolicyWriteBlock(queryClient, policyAccount, policy)) {
        notify('操作已提交，请刷新公告核对阅读状态');
        return;
      }
      const decision = decisionForRef.current({
        action: 'policy',
        objectAllowed: accepted ? policy.canAccept : policy.canRevoke,
        targetPresent: /^[1-9]\d*$/.test(policy.postId)
      });
      if (!decision.allowed) {
        notify(topicActionDecisionMessage(decision));
        return;
      }
      const run = policies.claim({ scope, busyDuringConfirmation: true });
      if (!run) return;
      const controller = run.controller;
      const isCurrent = () =>
        policies.owns(run) &&
        !controller.signal.aborted &&
        currentViewRef.current.active &&
        policyScopeRef.current === scope;
      const assertCurrent = (ticket: WritableSessionTicket, beforeSend = false) => {
        if (!isCurrent()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
        assertWritableTicket(ticket);
        if (!beforeSend) return;
        if (readDiscoursePolicyWriteBlock(queryClient, ticket, policy)) {
          throw new HandledMutationError('操作已提交，请刷新公告核对阅读状态', 'blocked', 'permission_denied');
        }
        const { topicDetail, topicReplies } = currentViewRef.current;
        const opening = topicDetail?.policy;
        const current =
          opening?.postId === policy.postId
            ? opening
            : topicReplies.find((reply) => reply.policy?.postId === policy.postId)?.policy;
        if (current?.version !== policy.version || !(accepted ? current.canAccept : current.canRevoke)) {
          throw new HandledMutationError('公告状态已变化，请刷新后重试', 'blocked', 'permission_denied');
        }
      };
      try {
        if (!accepted) {
          const confirmed = await new Promise<boolean>((resolve) => {
            let settled = false;
            const finish = (value: boolean) => {
              if (settled) return;
              settled = true;
              controller.signal.removeEventListener('abort', cancel);
              resolve(value);
            };
            const cancel = () => finish(false);
            controller.signal.addEventListener('abort', cancel, { once: true });
            Alert.alert(
              '撤销阅读确认？',
              '撤销后将恢复为尚未确认阅读。',
              [
                { text: '取消', style: 'cancel', onPress: cancel },
                { text: '撤销确认', style: 'destructive', onPress: () => finish(true) }
              ],
              { cancelable: true, onDismiss: cancel }
            );
          });
          if (!confirmed || !isCurrent()) return;
        }
        if (!policies.beginSend(run)) return;
        const trace = beginDiagnosticTrace('topic', 'apply', { source: 'linuxdo' });
        await executeMutation(actionTopic, {
          actionKey: `policy:${policy.postId}:${policy.version}`,
          busy: true,
          decision: { action: 'policy', objectAllowed: accepted ? policy.canAccept : policy.canRevoke },
          trace,
          isCurrent,
          task: async (ticket) => {
            assertCurrent(ticket, true);
            try {
              const result = await setLinuxDoPolicyAcceptance({
                policy,
                accepted,
                signal: controller.signal,
                userAgent: linuxDoUserAgent(),
                fetcher: withRequestBeforeSend(withDiagnosticFetcher(trace, authenticatedFetcher), () =>
                  assertCurrent(ticket, true)
                )
              });
              assertCurrent(ticket);
              if (!result.confirmed) {
                const message = result.message || '操作结果尚未确认，请刷新公告核对';
                notify(message);
                throw new HandledMutationError(message, 'failure', 'invalid_response');
              }
              recordDiscoursePolicyReceipt(queryClient, ticket, {
                postId: policy.postId,
                version: policy.version,
                accepted
              });
              return {
                afterSuccess: async () => {
                  if (!isCurrent()) return false;
                  try {
                    const result = await refreshWholeTopicRef.current();
                    return result === 'completed' || result === true;
                  } catch {
                    return false;
                  }
                },
                successMessage: (refreshed) =>
                  refreshed === false
                    ? '提交已由原站确认，但阅读状态刷新失败，请刷新公告核对'
                    : '提交已由原站确认，阅读状态以刷新后的公告为准'
              };
            } catch (error) {
              if (!isCurrent()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
              if (
                error instanceof HandledMutationError ||
                isRawUnauthorized(error) ||
                errorRequiresAccountRecheck(error) ||
                isLinuxDoCloudflareError(error)
              )
                throw error;
              const message = errorMessage(error);
              if (isLoginRequiredError(error)) showLinuxDoVerification(message);
              else notify(message);
              throw new HandledMutationError(message, 'failure', normalizeDiagnosticReason(error));
            }
          }
        });
      } finally {
        policies.finish(run);
      }
    },
    [
      currentViewRef,
      assertWritableTicket,
      authenticatedFetcher,
      decisionForRef,
      actionTopic,
      executeMutation,
      linuxDoUserAgent,
      notify,
      policyAccount,
      policyScope,
      policyScopeRef,
      queryClient,
      refreshWholeTopicRef,
      showLinuxDoVerification,
      policies
    ]
  );

  const { editReply, submitReply, deleteReply } = useTopicReplyActions(context);
  const { votePoll, lockNodeSeekPoll } = useTopicPollActions(context);
  return {
    ...discoursePosts,
    ...editorTools,
    ...replyMedia,
    ...stardust,
    ...interactions,
    actionBusy: actionBusy || Boolean(replyMedia.replyFilePickerPending),
    replyImageUploading,
    decisionFor,
    deleteReply,
    editReply,
    loadLinuxDoPollCapabilities,
    policySubmissions,
    setPolicyAcceptance,
    lockNodeSeekPoll,
    submitReply,
    votePoll
  };
}

export type TopicActionsController = ReturnType<typeof useTopicActionsController>;
