import {
  readDiscoursePolicyWriteBlock,
  submitDiscoursePolicy,
  selectDiscoursePolicyWriteBlock,
  useDiscoursePolicyState
} from '@/platform/query/discoursePolicyCache';
import { loadLinuxDoEditorPollRules } from '@/sources/composerGateway';
import { useDiscoursePolicyOperation } from '@/ui/hooks/useDiscoursePolicyOperation';
import { useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AppDialog, useDialogSignal } from '@/ui/controls/appDialog';
import { forumWrites } from '@/platform/query/forumWrites';
import { useDiscoursePostActions } from './useDiscoursePostActions';
import { useTopicEditorTools } from './useTopicEditorTools';
import { useTopicInteractions } from './useTopicInteractions';
import { useTopicReplyMedia } from './useTopicReplyMedia';
import { useTopicSiteRequests, type SiteActionRequests } from './useTopicSiteRequests';
import { useTopicStardust } from './useTopicStardust';

import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { canToggleDiscourseLike } from '@/domain/forum/discourseReactions';
import type { Topic } from '@/domain/forum/models';
import { isDiscourseSource, isSessionSource } from '@/domain/forum/sourceCatalog';
import { topicKey } from '@/domain/reader/readerData';
import {
  confirmedNodeSeekUserId,
  accountSessionIdentityKey,
  confirmedAccountIdentityKey
} from '@/domain/session/siteSessionState';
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
  type RequestDispatchState,
  rejectUnauthorizedResponse,
  RequestCanceledError
} from '@/platform/network/request';
import { claimReadError } from '@/platform/query/queryEntry';
import { forumQueryKeys, linuxDoPollCapabilitiesQuery } from '@/platform/query/serverState';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import { setLinuxDoPolicyAcceptance } from '@/sources/topicInteractions';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import type { LinuxDoEditorErrorHandler } from '@/ui/composer/linuxDoComposerServices';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { ReplyRefreshCommand } from '../model/types';
import { canEditNodeSeekReply, canSubmitReplyToTopic } from './actionHelpers';
import { decideTopicAction, type TopicActionDecisionFor, topicActionDecisionMessage } from './topicActionDecision';
import { isRawUnauthorized, writeFailureOutcome } from '@/platform/network/writeOutcome';
import { HandledMutationError, isLoginRequiredError, TopicWriteFailure } from './topicActionDelivery';
import type { ActionCacheKeys, TopicActionsRuntime, TopicMutationTools, ReplyEditingTools } from './topicActionRuntime';
import { replyViewKeys, retireSharedTopic } from '../model/topicReplyViews';
import { canDeleteTopicReply } from './replyTarget';
import { useTopicActionMutations } from './useTopicActionMutations';
import { useTopicPollActions } from './useTopicPollActions';
import { useTopicReplyActions } from './useTopicReplyActions';

export function useTopicActionsController(runtime: TopicActionsRuntime) {
  const {
    active,
    isRouteFocused,
    sessionEpochs,
    linuxDoUserAgent,
    openLogin,
    showLinuxDoVerification,
    ensureWritableSession,
    ensureNodeImageApiKey,
    getNodeSeekUserAgent,
    fetcher,
    isWritableSessionTicketCurrent,
    notify: showMessage,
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

  const writableTicketCurrentRef = useCommittedRef(isWritableSessionTicketCurrent);
  const {
    state: { replyComposerIntent, replyOrder, selectedTopic },
    commands: { topic: topicCommands }
  } = topicSession;
  const replyWindow = useCommittedRef({ order: replyOrder, owner: replyWindowOwner });
  const refreshTopicRepliesRef = useCommittedRef(refreshTopicReplies);
  const refreshWholeTopicRef = useCommittedRef(refreshWholeTopic);
  const replyComposerIntentRef = useCommittedRef(replyComposerIntent);
  const getReplyComposerIntent = useCallback(() => replyComposerIntentRef.current, [replyComposerIntentRef]);
  const currentWritableTicket = useCallback(
    (ticket: WritableSessionTicket) => writableTicketCurrentRef.current(ticket),
    [writableTicketCurrentRef]
  );
  const actionTopic = topicDetail || selectedTopic;
  const policyIdentityKey = accountSessionIdentityKey(siteSessionViewModels.linuxdo);
  const policyScope = `${actionTopic?.source}:${actionTopic?.id}:${sessionEpochs.linuxdo}:${policyIdentityKey}`;
  const currentViewRef = useCommittedRef({ active, topicDetail, topicReplies, scope: policyScope });
  const actionSource = actionTopic?.source;
  const reject401Fetcher = useMemo(
    () => (actionSource ? rejectUnauthorizedResponse(actionSource, fetcher) : fetcher),
    [actionSource, fetcher]
  );
  const reportAccountError = useCallback(
    (error: unknown, ticket: WritableSessionTicket | undefined, trace?: DiagnosticTrace, ownsRoute?: () => boolean) => {
      // Session observations outlive a page. Only presenting a challenge requires the originating visit.
      if (!ticket || !currentWritableTicket(ticket)) return;
      if (isRawUnauthorized(error)) onSessionExpired(ticket.source, ticket.sessionEpoch);
      else if (ticket.source === 'linuxdo') {
        if (errorRequiresAccountRecheck(error))
          requestAccountRecheck(ticket.source, ticket.sessionEpoch, trace?.traceId);
        else if (isLinuxDoCloudflareError(error) && currentViewRef.current.active && ownsRoute?.())
          showLinuxDoVerification(errorMessage(error), { kind: 'website', isCurrent: ownsRoute });
      }
    },
    [currentViewRef, currentWritableTicket, onSessionExpired, requestAccountRecheck, showLinuxDoVerification]
  );
  const nodeSeekUserId = confirmedNodeSeekUserId(siteSessionViewModels.nodeseek);

  const confirmationSource = actionTopic && isSessionSource(actionTopic.source) ? actionTopic.source : undefined;
  const confirmationSession = confirmationSource ? siteSessionViewModels[confirmationSource] : undefined;
  const confirmationIdentity = confirmationSession && confirmedAccountIdentityKey(confirmationSession);
  const confirmationEpoch = confirmationSource ? sessionEpochs[confirmationSource] : undefined;
  const confirmationTopic = active && actionTopic ? topicKey(actionTopic) : undefined;
  const writes =
    confirmationSource && confirmationTopic && confirmationIdentity && confirmationEpoch !== undefined
      ? forumWrites(queryClient, {
          source: confirmationSource,
          identityKey: confirmationIdentity,
          sessionEpoch: confirmationEpoch
        })
      : undefined;
  const actionVisit = useScopedVisit(writes ? JSON.stringify([writes.owner, confirmationTopic]) : null);
  const actionDialogSignal = useDialogSignal(writes ? actionVisit : null);
  const ownsActionVisit = useCallback(
    () => actionVisit.isCurrent() && isRouteFocused() && writes?.active === true && currentWritableTicket(writes.owner),
    [actionVisit, currentWritableTicket, isRouteFocused, writes]
  );
  const notify = useCallback(
    (message: string) => {
      if (isRouteFocused() && (actionVisit.scope === null || actionVisit.isCurrent())) showMessage(message);
    },
    [actionVisit, isRouteFocused, showMessage]
  );
  const pending = useSyncExternalStore(writes?.interactions.subscribe ?? (() => () => {}), () =>
    writes?.interactions.snapshot()
  );
  const polls = useSyncExternalStore(writes?.subscribe ?? (() => () => {}), () => writes?.polls);
  const needsActionCheck = useCallback(
    (actionKey: string) => Boolean(pending?.has(actionKey) || polls?.get(actionKey)?.phase === 'awaiting-read'),
    [pending, polls]
  );
  const pollRulesQuery = linuxDoPollCapabilitiesQuery(confirmationIdentity, confirmationEpoch, async ({ signal }) => {
    const ticket = await ensureWritableSession('linuxdo');
    const trace = beginDiagnosticTrace('reply', 'load-poll-capabilities', { source: 'linuxdo' });
    try {
      if (ticket.identityKey !== confirmationIdentity || ticket.sessionEpoch !== confirmationEpoch)
        throw new RequestCanceledError();
      const rules = await loadLinuxDoEditorPollRules({
        ticket,
        isCurrent: currentWritableTicket,
        fetcher: withDiagnosticFetcher(trace, reject401Fetcher),
        userAgent: linuxDoUserAgent(),
        signal
      });
      finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', itemCount: rules.groups.length });
      return rules;
    } catch (error) {
      reportAccountError(error, ticket, trace);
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
  const {
    data: pollRules,
    error: pollError,
    isFetchedAfterMount
  } = useQuery({
    ...pollRulesQuery,
    enabled: checkRestrictedVotes,
    subscribed: checkRestrictedVotes,
    refetchOnMount: true
  });
  // Restricted polls and the reply editor can observe the same failed read on this visit.
  const [handledPollErrors] = useState(() => new WeakMap<Query, number>());
  const showEditorVerification = useCallback<LinuxDoEditorErrorHandler>(
    (error, operation) => {
      if (!isLinuxDoCloudflareError(error) || !ownsActionVisit()) return;
      if (operation === 'load-linuxdo-poll-capabilities') {
        const key = forumQueryKeys.linuxDoPollCapabilities(confirmationIdentity, confirmationEpoch);
        if (!claimReadError(queryClient, handledPollErrors, key, error)) return;
      }
      reportAccountError(error, writes?.owner, undefined, ownsActionVisit);
    },
    [
      confirmationEpoch,
      confirmationIdentity,
      handledPollErrors,
      ownsActionVisit,
      queryClient,
      reportAccountError,
      writes
    ]
  );
  useEffect(() => {
    if (checkRestrictedVotes && isFetchedAfterMount && pollError)
      showEditorVerification(pollError, 'load-linuxdo-poll-capabilities');
  }, [checkRestrictedVotes, isFetchedAfterMount, pollError, showEditorVerification]);
  const { policies, policyBusy, policyScopeRef } = useDiscoursePolicyOperation(policyScope);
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
  }, [active, policyScope, siteSessionViewModels.linuxdo.hasConfirmedAccount, policies]);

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
      } else if (request.action === 'edit-reply') {
        objectAllowed ??=
          request.reply && actionTopic?.source === 'nodeseek'
            ? canEditNodeSeekReply(request.reply, nodeSeekUserId)
            : request.reply?.canEdit === true;
        targetPresent ??= Boolean(
          request.reply?.commentId && (request.reply.contentMarkdown || actionTopic?.source === 'linuxdo')
        );
      } else if (request.action === 'delete-reply') {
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
      const access = readGateway.getReadPlans(topic.source, 'topic', 'replies', 'reply');
      if (
        ticket &&
        (topic.source !== ticket.source ||
          access.topic.sessionEpoch !== ticket.sessionEpoch ||
          access.topic.state !== 'ready' ||
          access.topic.lane !== 'authenticated')
      )
        throw new RequestCanceledError();
      return replyViewKeys(access, topic.id, selectedTopic?.isPrivateMessage, replyWindow.current, quotedFloor);
    },
    [readGateway, replyWindow, selectedTopic?.isPrivateMessage]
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
    ownsActionVisit,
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
        return 'stale' as const;
      }
      if (topicCommands.getCurrentKey() !== topicKey(topic)) {
        retireSharedTopic(queryClient, cacheKeys(topic));
        markDiagnosticStage(trace, 'apply', { source: topic.source, state: 'cache-removed' });
        return 'stale' as const;
      }
      return refreshTopicRepliesRef.current(command, trace);
    },
    [currentViewRef, cacheKeys, queryClient, refreshTopicRepliesRef, topicCommands]
  );

  const { runLinuxDoRequest, runNodeSeekRequest, runYaohuoRequest, materializeNodeSeekPolls } = useTopicSiteRequests(
    { getNodeSeekUserAgent, linuxDoUserAgent, openLogin, notify },
    { assertWritableTicket, reject401Fetcher, assertReplyNotEnded }
  );
  const cachedMutation: TopicMutationTools = { notify, queryClient, cacheKeys, executeMutation };
  const replyEditing: ReplyEditingTools = {
    active,
    sessionEpochs,
    linuxDoUserAgent,
    ensureWritableSession,
    siteSessionViewModels,
    topicReplies,
    topicSession,
    reject401Fetcher,
    assertReplyNotEnded,
    currentWritableTicket,
    actionTopic,
    assertCurrentReplyEdit,
    getReplyComposerIntent
  };
  const siteActions: SiteActionRequests = { runNodeSeekRequest, runLinuxDoRequest, runYaohuoRequest };
  const discoursePosts = useDiscoursePostActions({
    ...cachedMutation,
    active,
    isRouteFocused,
    sessionEpochs,
    showLinuxDoVerification,
    ensureWritableSession,
    readGateway,
    assertWritableTicket,
    actionDialogSignal,
    ownsActionVisit,
    reportAccountError,
    currentWritableTicket,
    writes,
    scope: policyScope,
    currentViewRef,
    isActionReserved,
    runLinuxDoRequest
  });
  const replyMedia = useTopicReplyMedia(
    {
      ...cachedMutation,
      ...replyEditing,
      isRouteFocused,
      ensureNodeImageApiKey,
      fetcher,
      assertWritableTicket,
      runLinuxDoRequest
    },
    actionBusy
  );
  const interactions = useTopicInteractions({
    ...cachedMutation,
    ...siteActions,
    readGateway,
    topicDetail,
    topicReplies,
    assertWritableTicket,

    currentWritableTicket,
    actionTopic,
    needsActionCheck
  });
  const stardust = useTopicStardust(
    {
      isRouteFocused,
      getNodeSeekUserAgent,
      reject401Fetcher,
      active,
      sessionEpochs,
      notify,
      actionTopic,
      actionDialogSignal,
      ownsActionVisit,
      executeMutation,
      runNodeSeekRequest
    },
    nodeSeekUserId
  );
  const editorTools = useTopicEditorTools(
    {
      linuxDoUserAgent,
      openLogin,
      ensureWritableSession,
      fetcher,
      assertWritableTicket,
      reject401Fetcher,
      ownsActionVisit,
      reportAccountError,
      actionTopic
    },
    { queryClient, getSignal: actionDialogSignal, pollQuery: () => pollRulesQuery, onError: showEditorVerification }
  );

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
          const confirmed = await AppDialog.ask(
            '撤销阅读确认？',
            '撤销后将恢复为尚未确认阅读。',
            { text: '撤销确认', style: 'destructive' },
            { signal: controller.signal }
          );
          if (!confirmed || !isCurrent()) return;
        }
        if (!policies.beginSend(run)) return;
        const trace = beginDiagnosticTrace('topic', 'apply', { source: 'linuxdo' });
        await executeMutation(actionTopic, {
          intent: 'write',
          actionKey: `policy:${policy.postId}:${policy.version}`,
          busy: true,
          decision: { action: 'policy', objectAllowed: accepted ? policy.canAccept : policy.canRevoke },
          trace,
          isCurrent,
          task: async (ticket) => {
            assertCurrent(ticket, true);
            let dispatch: RequestDispatchState | undefined;
            try {
              const result = await submitDiscoursePolicy(
                queryClient,
                ticket,
                policy,
                accepted,
                (assertOwner, dispatchState) => {
                  dispatch = dispatchState;
                  return setLinuxDoPolicyAcceptance({
                    policy,
                    accepted,
                    signal: controller.signal,
                    userAgent: linuxDoUserAgent(),
                    fetcher: withDiagnosticFetcher(trace, reject401Fetcher),
                    dispatchState,
                    assertCurrent: () => {
                      assertOwner();
                      assertCurrent(ticket, true);
                    }
                  });
                }
              );
              if (!result.confirmed) {
                const message = result.message || '操作结果尚未确认，请刷新公告核对';
                if (isCurrent() && currentWritableTicket(ticket)) notify(message);
                throw new TopicWriteFailure(
                  'uncertain',
                  new HandledMutationError(message, 'failure', 'invalid_response')
                );
              }
              return {
                receipt: 'confirmed',
                refresh: () => refreshWholeTopicRef.current(),
                successMessage: (sync) =>
                  sync === 'refresh-failed'
                    ? '提交已由原站确认，但阅读状态刷新失败，请刷新公告核对'
                    : '提交已由原站确认，阅读状态以刷新后的公告为准'
              };
            } catch (error) {
              if (error instanceof TopicWriteFailure) throw error;
              const receipt = dispatch ? writeFailureOutcome({ dispatchState: dispatch }, error) : 'not-sent';
              if (
                !isCurrent() ||
                !currentWritableTicket(ticket) ||
                error instanceof HandledMutationError ||
                isRawUnauthorized(error) ||
                errorRequiresAccountRecheck(error) ||
                isLinuxDoCloudflareError(error)
              )
                throw new TopicWriteFailure(receipt, error);
              const message = receipt === 'uncertain' ? '操作结果尚未确认，请刷新公告核对' : errorMessage(error);
              if (isLoginRequiredError(error)) openLogin('linuxdo', message);
              else notify(message);
              throw new TopicWriteFailure(
                receipt,
                new HandledMutationError(message, 'failure', normalizeDiagnosticReason(error))
              );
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
      currentWritableTicket,
      reject401Fetcher,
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
      openLogin,
      policies
    ]
  );

  const { editReply, submitReply, deleteReply } = useTopicReplyActions({
    ...cachedMutation,
    ...replyEditing,
    ...siteActions,
    openLogin,
    showLinuxDoVerification,
    reportAccountError,
    readGateway,
    actionDialogSignal,
    ownsActionVisit,
    decisionFor,
    refreshRepliesAfterWrite,
    materializeNodeSeekPolls
  });
  const { votePoll, lockNodeSeekPoll } = useTopicPollActions({
    ...cachedMutation,
    readGateway,
    ...siteActions,
    getNodeSeekUserAgent,
    assertWritableTicket,
    reject401Fetcher,
    reportAccountError,

    actionDialogSignal,
    ownsActionVisit,
    actionTopic,
    decisionFor
  });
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
    policySubmissions,
    setPolicyAcceptance,
    lockNodeSeekPoll,
    submitReply,
    votePoll
  };
}

export type TopicActionsController = ReturnType<typeof useTopicActionsController>;
