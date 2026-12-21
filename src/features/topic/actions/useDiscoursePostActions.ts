import { projectQueryData } from '@/platform/query/queryEntry';
import {
  canReconcileDiscoursePost,
  type DiscoursePostCheck,
  discourseBoostStats,
  type DiscourseInteractionPatch,
  discourseReactionPreview
} from '@/domain/forum/discourseInteractions';
import { canToggleDiscourseLike } from '@/domain/forum/discourseReactions';
import { mapChanged } from '@/domain/forum/mapChanged';
import type { Reply, TopicDetail } from '@/domain/forum/models';
import { topicActionStateKey } from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/reader/readerData';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import {
  diagnosticRef,
  type DiagnosticTrace,
  normalizeDiagnosticReason
} from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import type { ForumWrites } from '@/platform/query/forumWrites';
import { forumQueryKeys } from '@/platform/query/serverState';
import { resumeExactQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { type DiscourseAction } from '@/sources/topicActionGateway';
import { discourseLikeReceipt, discoursePostFields, linuxDoBoostFromData } from '@/sources/topicInteractions';
import { queryOptions } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useDraftState } from '@/ui/hooks/useDraftState';
import { confirmTopicAction } from './topicActionConfirmation';
import { HandledMutationError, TopicWriteFailure, mutationFailure, writeDeliveryOutcome } from './topicActionDelivery';
import type {
  TopicMutationTools,
  TopicMutationResult,
  TopicActionsRuntime,
  TopicWriteControls,
  TopicActionScope,
  MutationVariables
} from './topicActionRuntime';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { TopicSiteRequests } from './useTopicSiteRequests';
import type { ReplyWindow } from '../model/replyPagination';
import { updateReplyWindows } from '../model/topicReplyViews';

type PostAction = Extract<DiscourseAction, { type: 'set-like' | 'toggle-reaction' | 'create-boost' | 'delete-boost' }>;

function postCheck(action: PostAction): DiscoursePostCheck {
  return action.type === 'delete-boost' ? { kind: action.type, boostId: action.boostId } : { kind: action.type };
}

export function useDiscoursePostActions({
  active,
  sessionEpochs,
  readGateway,
  showLinuxDoVerification,
  isRouteFocused,
  ensureWritableSession,
  notify,
  cacheKeys,
  actionDialogSignal,
  ownsActionVisit,
  assertWritableTicket,
  reportAccountError,
  writes,
  executeMutation,
  currentWritableTicket,
  scope,
  currentViewRef,
  isActionReserved,
  runLinuxDoRequest,
  queryClient
}: TopicMutationTools &
  Pick<
    TopicActionsRuntime,
    'active' | 'isRouteFocused' | 'sessionEpochs' | 'showLinuxDoVerification' | 'ensureWritableSession' | 'readGateway'
  > &
  Pick<
    TopicWriteControls,
    'assertWritableTicket' | 'ownsActionVisit' | 'currentWritableTicket' | 'reportAccountError'
  > & { writes: ForumWrites | undefined } & Pick<
    TopicActionScope,
    'actionDialogSignal' | 'scope' | 'currentViewRef' | 'isActionReserved'
  > &
  Pick<TopicSiteRequests, 'runLinuxDoRequest'>) {
  type BoostDraft = { postId: number; content: string };
  type BoostEditor = { opening?: { postId: number }; drafts: Record<number, BoostDraft> };
  const [boostEditor, currentEditor, publishEditor] = useDraftState<BoostEditor>({ drafts: {} });
  const { opening } = boostEditor;
  const boostComposer = opening ? boostEditor.drafts[opening.postId] : null;
  const closeBoostComposer = useCallback(
    (postId?: number) => {
      const editor = currentEditor.current;
      if (!opening || editor.opening !== opening || (postId !== undefined && postId !== opening.postId)) return;
      publishEditor({ drafts: editor.drafts });
    },
    [currentEditor, opening, publishEditor]
  );
  useLayoutEffect(() => {
    publishEditor({ drafts: {} });
  }, [scope, publishEditor]);
  useLayoutEffect(() => {
    if (!active) closeBoostComposer();
  }, [active, closeBoostComposer]);

  type PostPatch = DiscourseInteractionPatch | ((post: Reply | TopicDetail) => DiscourseInteractionPatch);

  const patchLinuxDoPost = useCallback(
    (
      postId: number,
      patch: PostPatch,
      keys: Pick<MutationVariables, 'detailKey' | 'repliesReadPlanScope'>,
      confirmed?: 'reaction' | 'boost'
    ) => {
      // Boosts and reactions serialize on the same post but confirm different fields.
      const confirmedTarget = confirmed && `${confirmed}:${postId}`;
      const update = <T extends Reply | TopicDetail>(post: T) =>
        post.commentId === postId ? { ...post, ...(typeof patch === 'function' ? patch(post) : patch) } : post;
      projectQueryData<TopicDetail>(
        queryClient,
        keys.detailKey,
        (current) => {
          const detail = update(current);
          const replies = mapChanged(detail.replies, update);
          return replies === detail.replies ? detail : { ...detail, replies };
        },
        confirmedTarget
      );
      updateReplyWindows(queryClient, keys, (replies) => mapChanged(replies, update), confirmedTarget);
    },
    [queryClient]
  );

  const linuxDoInteractionConfigQuery = useMemo(
    () => ({
      queryKey: forumQueryKeys.interactionConfig(sessionEpochs.linuxdo),
      staleTime: 5 * 60_000,
      queryFn: ({ signal }: { signal: AbortSignal }) => readGateway.getLinuxDoInteractionConfig({ signal })
    }),
    [readGateway, sessionEpochs.linuxdo]
  );

  const verifyLinuxDoInteractionConfig = useCallback(
    (message: string, isCurrent = ownsActionVisit) => {
      if (!isCurrent()) return false;
      showLinuxDoVerification(message, {
        queryKey: linuxDoInteractionConfigQuery.queryKey,
        explicit: true,
        isCurrent,
        resume: async (signal) => {
          const result = await resumeExactQuery(queryClient, linuxDoInteractionConfigQuery, isCurrent, signal);
          if (result.kind === 'failed') return sourceReadRecoveryOutcome('linuxdo', result.error);
          return result.kind === 'success' ? 'completed' : 'stale';
        }
      });
      return true;
    },
    [ownsActionVisit, linuxDoInteractionConfigQuery, queryClient, showLinuxDoVerification]
  );

  const loadLinuxDoInteractionConfig = useCallback(
    async (ownsAction: () => boolean) => {
      try {
        return await queryClient.fetchQuery(linuxDoInteractionConfigQuery);
      } catch (error) {
        if (!isLinuxDoCloudflareError(error)) throw error;
        const message = errorMessage(error);
        if (!verifyLinuxDoInteractionConfig(message, () => ownsAction() && isRouteFocused()))
          throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
        throw new HandledMutationError(message, 'blocked', 'verification_required');
      }
    },
    [isRouteFocused, linuxDoInteractionConfigQuery, queryClient, verifyLinuxDoInteractionConfig]
  );

  const interactionReadsRef = useRef(
    new Map<number, { controller: AbortController; promise: Promise<ReadResumeOutcome> }>()
  );

  const getLinuxDoPost = useCallback(
    (postId: number) => {
      const view = currentViewRef.current;
      if (!view.topicDetail || view.topicDetail.source !== 'linuxdo') return null;
      const keys = cacheKeys(view.topicDetail);
      const cachedOpening = queryClient.getQueryData<TopicDetail>(keys.detailKey);
      const cachedReplies = queryClient.getQueryData<ReplyWindow>(keys.repliesKey);
      const opening = cachedOpening || view.topicDetail;
      if (opening.commentId === postId) return { opening, target: opening };
      const matches = (post: Reply) => post.commentId === postId;
      for (const page of cachedReplies?.pages ?? []) {
        const target = page.items.find(matches);
        if (target) return { opening, target };
      }
      const fallback = cachedOpening ? cachedOpening.replies : !cachedReplies ? view.topicReplies : undefined;
      const target = fallback?.find(matches);
      return target ? { opening, target } : null;
    },
    [cacheKeys, currentViewRef, queryClient]
  );

  useLayoutEffect(
    () => () => {
      interactionReadsRef.current.forEach(({ controller }) => controller.abort());
      interactionReadsRef.current.clear();
    },
    [active, scope]
  );

  const recheckLinuxDoPost = useCallback(
    async (
      postId: number,
      suppliedTicket?: WritableSessionTicket,
      parentTrace?: DiagnosticTrace,
      refreshed?: DiscoursePostCheck
    ): Promise<ReadResumeOutcome> => {
      const pending = interactionReadsRef.current.get(postId);
      if (pending) return pending.promise;
      const { opening, target } = getLinuxDoPost(postId) || {};
      const trace = beginDiagnosticTrace('topic', 'interaction-reconcile', {
        source: 'linuxdo',
        parentTraceId: parentTrace?.traceId,
        ...(opening ? { topicRef: diagnosticRef('topic', topicKey(opening)) } : {})
      });
      if (!opening || opening.source !== 'linuxdo' || !target) {
        finishDiagnosticTrace(trace, 'blocked', { source: 'linuxdo', reason: 'missing_target' });
        return 'failed';
      }
      const actionKey = topicActionStateKey({ topicKey: topicKey(opening), targetId: postId, action: 'like' });
      const checks = writes?.interactions;
      const pendingCheck = checks?.snapshot().get(actionKey);
      if (!suppliedTicket && isActionReserved(`${opening.source}:${opening.id}:${actionKey}`)) {
        finishDiagnosticTrace(trace, 'blocked', { source: 'linuxdo', reason: 'busy' });
        return 'failed';
      }
      const floor = opening.commentId === postId ? 1 : 'floor' in target ? target.floor : undefined;
      if (!floor) {
        finishDiagnosticTrace(trace, 'blocked', { source: 'linuxdo', reason: 'missing_target' });
        return 'failed';
      }
      const controller = new AbortController();
      const scope = currentViewRef.current.scope;
      const promise = (async (): Promise<ReadResumeOutcome> => {
        let ticket = suppliedTicket;
        try {
          ticket ??= await ensureWritableSession('linuxdo');
          if (!currentViewRef.current.active || scope !== currentViewRef.current.scope || controller.signal.aborted)
            throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
          assertWritableTicket(ticket);
          const reply = await readGateway.getReply(
            {
              source: 'linuxdo',
              id: opening.id,
              floor,
              signal: controller.signal
            },
            { trace }
          );
          if (
            !currentViewRef.current.active ||
            scope !== currentViewRef.current.scope ||
            controller.signal.aborted ||
            checks?.snapshot().get(actionKey) !== pendingCheck ||
            reply.commentId !== postId
          ) {
            finishDiagnosticTrace(trace, controller.signal.aborted ? 'canceled' : 'stale', {
              source: 'linuxdo',
              floor,
              reason: controller.signal.aborted ? 'canceled' : 'stale',
              isTargetMatch: reply.commentId === postId
            });
            return 'stale';
          }
          assertWritableTicket(ticket);
          const check = pendingCheck ?? refreshed;
          if (check && (check.kind === 'state' || !canReconcileDiscoursePost(check, reply))) {
            finishDiagnosticTrace(trace, 'failure', { source: 'linuxdo', floor, reason: 'unconfirmed' });
            return 'failed';
          }
          const reactions = {
            currentUserReaction: reply.currentUserReaction,
            reactionSummary: reply.reactionSummary,
            likeCount: reply.likeCount,
            liked: reply.liked,
            canLike: reply.canLike
          };
          const boosts = { siteExtension: reply.siteExtension };
          const keys = cacheKeys(opening, ticket);
          if (!check) patchLinuxDoPost(postId, { ...reactions, ...boosts }, keys);
          else if (check.kind === 'create-boost' || check.kind === 'delete-boost')
            patchLinuxDoPost(postId, boosts, keys, 'boost');
          else patchLinuxDoPost(postId, reactions, keys, 'reaction');
          checks?.confirm(actionKey, pendingCheck);
          finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', floor, state: 'confirmed', localApplied: true });
          return 'completed';
        } catch (error) {
          if (!suppliedTicket && !controller.signal.aborted && isLinuxDoCloudflareError(error))
            reportAccountError(error, ticket, trace, ownsActionVisit);
          const failure = mutationFailure(error);
          finishDiagnosticTrace(trace, controller.signal.aborted ? 'canceled' : failure.outcome, {
            source: 'linuxdo',
            floor,
            reason: controller.signal.aborted ? 'canceled' : failure.reason
          });
          return controller.signal.aborted || failure.outcome === 'stale' || failure.outcome === 'canceled'
            ? 'stale'
            : 'failed';
        } finally {
          if (interactionReadsRef.current.get(postId)?.controller === controller)
            interactionReadsRef.current.delete(postId);
        }
      })();
      interactionReadsRef.current.set(postId, { controller, promise });
      return promise;
    },
    [
      isActionReserved,
      writes,
      currentViewRef,
      assertWritableTicket,
      cacheKeys,
      ownsActionVisit,
      ensureWritableSession,
      getLinuxDoPost,
      patchLinuxDoPost,
      readGateway,
      reportAccountError
    ]
  );

  const mutateLinuxDoPost = useCallback(
    async (
      postId: number,
      intent:
        | { kind: 'reaction'; reactionId?: string }
        | { kind: 'create-boost'; draft: BoostDraft }
        | { kind: 'delete-boost'; boostId: number },
      confirmation?: () => boolean
    ): Promise<TopicMutationResult> => {
      const notSent = (): TopicMutationResult => ({
        receipt: 'not-sent',
        page: ownsActionVisit() ? 'current' : 'stale'
      });
      // Text events belong to an opening. Sending requires the exact draft that the user approved.
      const ownsDraft = () =>
        intent.kind !== 'create-boost' ||
        (currentEditor.current.opening?.postId === postId && currentEditor.current.drafts[postId] === intent.draft);
      if (confirmation?.() === false || !ownsDraft()) return notSent();
      const { opening, target } = getLinuxDoPost(postId) || {};
      if (!opening || opening.source !== 'linuxdo' || !target || ('systemAction' in target && target.systemAction))
        return notSent();
      const action = intent.kind === 'reaction' ? 'like' : 'boost';
      const actionKey = topicActionStateKey({ topicKey: topicKey(opening), targetId: postId, action });
      if (writes?.interactions.snapshot().has(actionKey)) {
        const reconciled = await recheckLinuxDoPost(postId);
        if (reconciled !== 'stale' && ownsActionVisit())
          notify(reconciled === 'completed' ? '已核对最新状态，请重新选择操作' : '互动结果尚未确认，请稍后刷新核对');
        return reconciled === 'completed'
          ? { receipt: 'checked', sync: 'applied', page: ownsActionVisit() ? 'current' : 'stale' }
          : notSent();
      }
      const isReaction = intent.kind === 'reaction';
      const permitsIntent = (post: Reply | TopicDetail) => {
        if (intent.kind === 'reaction') return canToggleDiscourseLike(post);
        if (intent.kind === 'create-boost') return post.siteExtension?.canBoost === true;
        return post.siteExtension?.boosts?.some((item) => item.id === intent.boostId && item.canDelete) === true;
      };
      const trace = beginDiagnosticTrace('topic', 'interaction', {
        source: 'linuxdo',
        action: isReaction ? 'like' : 'boost',
        requestType: intent.kind === 'reaction' ? 'interaction' : intent.kind,
        topicRef: diagnosticRef('topic', topicKey(opening)),
        floor: opening.commentId === postId ? 1 : 'floor' in target ? target.floor : undefined
      });
      const scope = currentViewRef.current.scope;
      const isCurrent = () =>
        currentViewRef.current.active && scope === currentViewRef.current.scope && confirmation?.() !== false;
      const currentWriteTarget = () => {
        if (!isCurrent() || !ownsDraft()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
        const current = getLinuxDoPost(postId)?.target;
        if (
          !current ||
          writes?.interactions.snapshot().has(actionKey) ||
          currentViewRef.current.topicDetail?.archived ||
          ('systemAction' in current && current.systemAction) ||
          !permitsIntent(current)
        )
          throw new HandledMutationError('当前内容不允许此操作', 'blocked', 'permission_denied');
        return current;
      };
      return executeMutation(opening, {
        intent: 'write',
        actionKey,
        busy: false,
        decision: { action, objectAllowed: !opening.archived && permitsIntent(target), target, targetPresent: true },
        trace,
        isCurrent,
        task: async (ticket, delivery) => {
          let resultPatch: PostPatch;

          interactionReadsRef.current.get(postId)?.controller.abort();
          interactionReadsRef.current.delete(postId);
          let rollback: DiscourseInteractionPatch | undefined;
          const keys = cacheKeys(opening, ticket);
          const ownsCache = () => scope === currentViewRef.current.scope && currentWritableTicket(ticket);
          const ownsConfigRead = () => isCurrent() && currentWritableTicket(ticket);
          let request: PostAction | undefined;
          try {
            if (intent.kind === 'reaction') {
              const config = await loadLinuxDoInteractionConfig(ownsConfigRead);
              assertWritableTicket(ticket);
              const latest = currentWriteTarget();
              const previous =
                latest.currentUserReaction?.id ??
                (latest.currentUserReaction === undefined && latest.liked ? config.reactionForLike : null);
              const id = intent.reactionId || previous || config.reactionForLike;
              if (config.reactionsEnabled && id !== previous && !config.enabledReactions.includes(id))
                throw new Error('当前站点不支持这个反应');
              if (!config.reactionsEnabled && intent.reactionId && id !== config.reactionForLike)
                throw new Error('当前站点未启用表情反应');
              request = config.reactionsEnabled
                ? { type: 'toggle-reaction', postId, reactionId: id }
                : { type: 'set-like', postId, active: !latest.liked };
              markDiagnosticStage(trace, 'guard', {
                source: 'linuxdo',
                requestType: request.type,
                isReactionsEnabled: config.reactionsEnabled,
                itemCount: config.enabledReactions.length
              });
              rollback = {
                currentUserReaction: latest.currentUserReaction,
                reactionSummary: latest.reactionSummary,
                likeCount: latest.likeCount,
                liked: latest.liked
              };
              patchLinuxDoPost(postId, discourseReactionPreview(latest, id, config.reactionForLike), keys);
              markDiagnosticStage(trace, 'apply', {
                source: 'linuxdo',
                requestType: request.type,
                state: 'optimistic',
                localApplied: true,
                mode: id === previous ? 'remove' : 'add'
              });
            } else if (intent.kind === 'create-boost') {
              const [config, emojis] = await Promise.all([
                loadLinuxDoInteractionConfig(ownsConfigRead),
                readGateway.getEmojiUrls({ source: 'linuxdo' })
              ]);
              assertWritableTicket(ticket);
              if (!config.boostsEnabled || !discourseBoostStats(intent.draft.content, emojis).valid)
                throw new Error('加电最多 16 个字符、5 个表情，请检查内容');
              request = { type: 'create-boost', postId, content: intent.draft.content };
            } else request = { type: 'delete-boost', boostId: intent.boostId };
            markDiagnosticStage(trace, 'guard', {
              source: 'linuxdo',
              requestType: request.type,
              state: 'ready',
              ...(intent.kind === 'create-boost' ? { contentLength: intent.draft.content.length } : {})
            });
            let reactionPatch: DiscourseInteractionPatch | undefined;
            const action = request;
            const boostReceipt: { created?: ReturnType<typeof linuxDoBoostFromData> } = {};
            await runLinuxDoRequest(request, trace, ticket, {
              beforeSend: currentWriteTarget,
              interactionReceipt: {
                delivery,
                accepts(body, status) {
                  if (action.type === 'create-boost') {
                    boostReceipt.created = linuxDoBoostFromData(body);
                    return boostReceipt.created !== null;
                  }
                  // BoostsController#destroy acknowledges deletion with HTTP 204.
                  if (action.type === 'delete-boost') return status === 204;
                  if (action.type === 'set-like') {
                    reactionPatch = discourseLikeReceipt(body, postId, action.active, status);
                    return Boolean(reactionPatch);
                  }
                  const fields = discoursePostFields(body);
                  if (!fields || fields.commentId !== postId || !('currentUserReaction' in fields)) return false;
                  reactionPatch = {
                    currentUserReaction: fields.currentUserReaction,
                    reactionSummary: fields.reactionSummary || [],
                    likeCount: fields.likeCount,
                    liked: fields.liked,
                    canLike: fields.canLike
                  };
                  return true;
                }
              }
            });
            if (intent.kind === 'reaction') {
              if (!reactionPatch) throw new Error('表情反应返回内容不完整');
              resultPatch = reactionPatch;
            } else if (intent.kind === 'create-boost') {
              const created = boostReceipt.created;
              if (!created) throw new Error('加电返回内容不完整');
              resultPatch = (post) => {
                const extension = post.siteExtension;
                const boosts = extension?.boosts ?? [];
                const exists = boosts.some((item) => item.id === created.id);
                return {
                  siteExtension: {
                    ...extension,
                    boosts: exists
                      ? boosts.map((item) => (item.id === created.id ? created : item))
                      : [...boosts, created],
                    boostCount: (extension?.boostCount ?? boosts.length) + (exists ? 0 : 1),
                    canBoost: false
                  }
                };
              };
            } else
              resultPatch = (post) => {
                const extension = post.siteExtension;
                const boosts = extension?.boosts ?? [];
                const remaining = boosts.filter((item) => item.id !== intent.boostId);
                return {
                  siteExtension: {
                    ...extension,
                    boosts: remaining,
                    boostCount: Math.max(
                      0,
                      (extension?.boostCount ?? boosts.length) - (boosts.length - remaining.length)
                    ),
                    canBoost: false
                  }
                };
              };
            markDiagnosticStage(trace, 'parse', {
              source: 'linuxdo',
              requestType: request.type,
              state: 'confirmed',
              serverConfirmed: true
            });
            return {
              receipt: 'confirmed',
              reconcileCache: () => {
                if (ownsCache())
                  patchLinuxDoPost(postId, resultPatch, keys, intent.kind === 'reaction' ? 'reaction' : 'boost');
              },
              applyResult: () => {
                if (intent.kind !== 'create-boost') return;
                const editor = currentEditor.current;
                if (editor.drafts[postId] !== intent.draft) return;
                const drafts = { ...editor.drafts };
                delete drafts[postId];
                publishEditor(editor.opening?.postId === postId ? { drafts } : { ...editor, drafts });
              },
              refresh:
                intent.kind === 'reaction'
                  ? undefined
                  : (variables) => recheckLinuxDoPost(postId, variables.ticket, trace, postCheck(action)),
              successMessage: (sync) =>
                sync === 'refresh-failed'
                  ? '操作已提交，请刷新核对最新状态'
                  : intent.kind === 'reaction'
                    ? '反应已更新'
                    : intent.kind === 'create-boost'
                      ? '加电已提交'
                      : '加电已删除'
            };
          } catch (error) {
            const outcome = writeDeliveryOutcome(delivery, error);
            if (outcome === 'uncertain') {
              if (request && writes?.active) writes.interactions.mark(actionKey, postCheck(request));
              if (rollback && ownsCache()) patchLinuxDoPost(postId, rollback, keys);
              if (isCurrent()) notify('互动结果尚未确认，请先核对，勿重复提交');
              markDiagnosticStage(trace, 'apply', {
                source: 'linuxdo',
                requestType: request?.type ?? 'interaction',
                state: 'unconfirmed',
                didDispatch: true,
                serverConfirmed: false,
                reason: 'unconfirmed'
              });
            } else if ((outcome === 'not-sent' || outcome === 'rejected') && rollback && ownsCache()) {
              patchLinuxDoPost(postId, rollback, keys);
              markDiagnosticStage(trace, 'rollback', {
                source: 'linuxdo',
                requestType: request?.type ?? 'interaction',
                state: 'local',
                localApplied: true,
                isServerRejected: error instanceof HandledMutationError && error.serverRejected,
                reason: normalizeDiagnosticReason(error)
              });
            }
            throw new TopicWriteFailure(outcome, error);
          }
        }
      });
    },
    [
      currentViewRef,
      currentEditor,
      publishEditor,
      assertWritableTicket,
      cacheKeys,
      currentWritableTicket,
      executeMutation,
      ownsActionVisit,
      getLinuxDoPost,
      loadLinuxDoInteractionConfig,
      writes,
      notify,
      patchLinuxDoPost,
      readGateway,
      recheckLinuxDoPost,
      runLinuxDoRequest
    ]
  );

  const reactToPost = useCallback(
    (postId: number, reactionId?: string) => mutateLinuxDoPost(postId, { kind: 'reaction', reactionId }),
    [mutateLinuxDoPost]
  );
  const openBoostComposer = useCallback(
    (postId: number) => {
      if (!ownsActionVisit()) return;
      const { drafts } = currentEditor.current;
      // Reopening adopts the saved text as a new draft, even if it hasn't changed.
      const draft = { postId, content: drafts[postId]?.content ?? '' };
      publishEditor({ opening: { postId }, drafts: { ...drafts, [postId]: draft } });
    },
    [currentEditor, ownsActionVisit, publishEditor]
  );

  const changeBoostContent = useCallback(
    (update: string | ((current: string) => string)) => {
      const editor = currentEditor.current;
      if (!opening || editor.opening !== opening) return false;
      const { postId } = opening;
      const current = editor.drafts[postId].content;
      const content = typeof update === 'string' ? update : update(current);
      if (content === current) return false;
      publishEditor({ opening, drafts: { ...editor.drafts, [postId]: { postId, content } } });
      return true;
    },
    [currentEditor, opening, publishEditor]
  );

  const submitBoost = useCallback(
    () =>
      boostComposer
        ? mutateLinuxDoPost(boostComposer.postId, { kind: 'create-boost', draft: boostComposer })
        : Promise.resolve<TopicMutationResult>({ receipt: 'not-sent', page: ownsActionVisit() ? 'current' : 'stale' }),
    [boostComposer, mutateLinuxDoPost, ownsActionVisit]
  );

  const deleteBoost = useCallback(
    (postId: number, boostId: number) => {
      if (!ownsActionVisit()) return;
      confirmTopicAction(actionDialogSignal(), '删除加电？', '确认删除这条加电内容？', '删除', () => {
        void mutateLinuxDoPost(postId, { kind: 'delete-boost', boostId }, ownsActionVisit);
      });
    },
    [actionDialogSignal, ownsActionVisit, mutateLinuxDoPost]
  );
  return {
    boostComposer,
    openBoostComposer,
    closeBoostComposer,
    changeBoostContent,
    submitBoost,
    deleteBoost,
    reactToPost,
    recheckLinuxDoPost,
    verifyLinuxDoInteractionConfig,
    linuxDoInteractionConfigQuery: queryOptions(linuxDoInteractionConfigQuery)
  };
}
