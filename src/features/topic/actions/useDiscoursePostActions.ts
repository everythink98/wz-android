import {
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
import { type RequestDispatchState } from '@/platform/network/request';
import { forumQueryKeys } from '@/platform/query/serverState';
import { resumeExactQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { type DiscourseAction } from '@/sources/topicActionGateway';
import { discourseLikeReceipt, discoursePostFields, linuxDoBoostFromData } from '@/sources/topicInteractions';
import { queryOptions } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { confirmTopicAction } from './topicActionConfirmation';
import {
  type TopicWriteDelivery,
  HandledMutationError,
  mutationFailure,
  writeDeliveryOutcome
} from './topicActionDelivery';
import type { TopicWriteContext } from './useTopicSiteRequests';
import type { MutationVariables, ReplyCache } from './topicActionRuntime';
import { updateReplyCache } from './topicReplyWriteCache';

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
  executeMutation,
  currentWritableTicket,
  scope,
  currentViewRef,
  isActionReserved,
  runLinuxDoRequest,
  queryClient
}: TopicWriteContext) {
  const [boostEditor, setBoostEditor] = useState<{ openPostId?: number; drafts: Record<number, string> }>({
    drafts: {}
  });
  const boostComposer = useMemo(() => {
    const postId = boostEditor.openPostId;
    return postId === undefined ? null : { postId, content: boostEditor.drafts[postId] ?? '' };
  }, [boostEditor]);
  const closeBoostComposer = useCallback((postId?: number) => {
    setBoostEditor((editor) =>
      editor.openPostId !== undefined && (postId === undefined || editor.openPostId === postId)
        ? { drafts: editor.drafts }
        : editor
    );
  }, []);
  useLayoutEffect(() => {
    setBoostEditor({ drafts: {} });
  }, [scope]);
  useLayoutEffect(() => {
    if (!active) closeBoostComposer();
  }, [active, closeBoostComposer]);

  type PostPatch = DiscourseInteractionPatch | ((post: Reply | TopicDetail) => DiscourseInteractionPatch);

  const patchLinuxDoPost = useCallback(
    (postId: number, patch: PostPatch, keys: Pick<MutationVariables, 'detailKey' | 'replyKeys'>) => {
      const update = <T extends Reply | TopicDetail>(post: T) =>
        post.commentId === postId ? { ...post, ...(typeof patch === 'function' ? patch(post) : patch) } : post;
      queryClient.setQueryData<TopicDetail>(keys.detailKey, (current) =>
        current
          ? {
              ...update(current),
              replies: mapChanged(current.replies, update)
            }
          : current
      );
      keys.replyKeys.forEach((key) => updateReplyCache(queryClient, key, (replies) => mapChanged(replies, update)));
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
        if (!verifyLinuxDoInteractionConfig(message, () => ownsAction() && isRouteFocused?.() !== false))
          throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
        throw new HandledMutationError(message, 'blocked', 'verification_required');
      }
    },
    [isRouteFocused, linuxDoInteractionConfigQuery, queryClient, verifyLinuxDoInteractionConfig]
  );

  const interactionReadsRef = useRef(new Map<number, { controller: AbortController; promise: Promise<boolean> }>());

  const getLinuxDoPost = useCallback(
    (postId: number) => {
      const view = currentViewRef.current;
      if (!view.topicDetail || view.topicDetail.source !== 'linuxdo') return null;
      const keys = cacheKeys(view.topicDetail);
      const cachedOpening = queryClient.getQueryData<TopicDetail>(keys.detailKey);
      const cachedReplies = queryClient.getQueryData<ReplyCache>(keys.repliesKey);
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
    async (postId: number, suppliedTicket?: WritableSessionTicket, parentTrace?: DiagnosticTrace) => {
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
        return false;
      }
      const actionKey = topicActionStateKey({ topicKey: topicKey(opening), targetId: postId, action: 'like' });
      if (!suppliedTicket && isActionReserved(`${opening.source}:${opening.id}:${actionKey}`)) {
        finishDiagnosticTrace(trace, 'blocked', { source: 'linuxdo', reason: 'busy' });
        return false;
      }
      const floor = opening.commentId === postId ? 1 : 'floor' in target ? target.floor : undefined;
      if (!floor) {
        finishDiagnosticTrace(trace, 'blocked', { source: 'linuxdo', reason: 'missing_target' });
        return false;
      }
      const controller = new AbortController();
      const scope = currentViewRef.current.scope;
      const promise = (async () => {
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
            reply.commentId !== postId
          ) {
            finishDiagnosticTrace(trace, controller.signal.aborted ? 'canceled' : 'stale', {
              source: 'linuxdo',
              floor,
              reason: controller.signal.aborted ? 'canceled' : 'stale',
              isTargetMatch: reply.commentId === postId
            });
            return false;
          }
          assertWritableTicket(ticket);
          patchLinuxDoPost(
            postId,
            {
              currentUserReaction: reply.currentUserReaction,
              reactionSummary: reply.reactionSummary,
              likeCount: reply.likeCount,
              liked: reply.liked,
              canLike: reply.canLike,
              siteExtension: reply.siteExtension
            },
            cacheKeys(opening, ticket)
          );
          finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', floor, state: 'confirmed', localApplied: true });
          return true;
        } catch (error) {
          if (!suppliedTicket && !controller.signal.aborted && isLinuxDoCloudflareError(error))
            reportAccountError(error, ticket, trace, ownsActionVisit);
          const failure = mutationFailure(error);
          finishDiagnosticTrace(trace, controller.signal.aborted ? 'canceled' : failure.outcome, {
            source: 'linuxdo',
            floor,
            reason: controller.signal.aborted ? 'canceled' : failure.reason
          });
          return false;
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
        | { kind: 'create-boost'; content: string }
        | { kind: 'delete-boost'; boostId: number },
      confirmation?: () => boolean
    ) => {
      if (confirmation?.() === false) return false;
      const { opening, target } = getLinuxDoPost(postId) || {};
      if (!opening || opening.source !== 'linuxdo' || !target || ('systemAction' in target && target.systemAction))
        return false;
      if (target.siteExtension?.interactionUnconfirmed) {
        const reconciled = await recheckLinuxDoPost(postId);
        notify(reconciled ? '已核对最新状态，请重新选择操作' : '互动结果尚未确认，请稍后刷新核对');
        return false;
      }
      const isReaction = intent.kind === 'reaction';
      const action = isReaction ? 'like' : 'boost';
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
        if (!isCurrent()) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
        const current = getLinuxDoPost(postId)?.target;
        if (
          !current ||
          current.siteExtension?.interactionUnconfirmed ||
          currentViewRef.current.topicDetail?.archived ||
          ('systemAction' in current && current.systemAction) ||
          !permitsIntent(current)
        )
          throw new HandledMutationError('当前内容不允许此操作', 'blocked', 'permission_denied');
        return current;
      };
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      const success = await executeMutation(opening, {
        actionKey: topicActionStateKey({ topicKey: topicKey(opening), targetId: postId, action }),
        busy: false,
        decision: { action, objectAllowed: !opening.archived && permitsIntent(target), target, targetPresent: true },
        trace,
        isCurrent,
        task: async (ticket) => {
          let resultPatch: PostPatch;

          interactionReadsRef.current.get(postId)?.controller.abort();
          interactionReadsRef.current.delete(postId);
          let request: DiscourseAction;
          let rollback: DiscourseInteractionPatch | undefined;
          const keys = cacheKeys(opening, ticket);
          const ownsCache = () => scope === currentViewRef.current.scope && currentWritableTicket(ticket);
          const ownsConfigRead = () => isCurrent() && currentWritableTicket(ticket);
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
            if (!config.boostsEnabled || !discourseBoostStats(intent.content, emojis).valid)
              throw new Error('加电最多 16 个字符、5 个表情，请检查内容');
            request = { type: 'create-boost', postId, content: intent.content };
          } else request = { type: 'delete-boost', boostId: intent.boostId };
          markDiagnosticStage(trace, 'guard', {
            source: 'linuxdo',
            requestType: request.type,
            state: 'ready',
            ...(intent.kind === 'create-boost' ? { contentLength: intent.content.length } : {})
          });
          const delivery: TopicWriteDelivery = { dispatchState };
          const reaction = request.type === 'set-like' || request.type === 'toggle-reaction' ? request : undefined;
          let reactionPatch: DiscourseInteractionPatch | undefined;
          try {
            const result = await runLinuxDoRequest(request, trace, ticket, {
              beforeSend: currentWriteTarget,
              dispatchState,
              interactionReceipt: reaction && {
                delivery,
                accepts(body, status) {
                  if (reaction.type === 'set-like') {
                    reactionPatch = discourseLikeReceipt(body, postId, reaction.active, status);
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
              const created = linuxDoBoostFromData(result);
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
            if (ownsCache()) patchLinuxDoPost(postId, resultPatch, keys);
            return {
              applyResult: () => {
                if (intent.kind !== 'create-boost') return;
                setBoostEditor((editor) => {
                  if (editor.drafts[postId] !== intent.content) return editor;
                  const drafts = { ...editor.drafts };
                  delete drafts[postId];
                  return editor.openPostId === postId ? { drafts } : { ...editor, drafts };
                });
              },
              afterSuccess:
                intent.kind === 'reaction'
                  ? undefined
                  : (variables) => recheckLinuxDoPost(postId, variables.ticket, trace),
              successMessage: (refreshed) =>
                refreshed === false
                  ? '操作已提交，请刷新核对最新状态'
                  : intent.kind === 'reaction'
                    ? '反应已更新'
                    : intent.kind === 'create-boost'
                      ? '加电已提交'
                      : '加电已删除'
            };
          } catch (error) {
            const outcome = writeDeliveryOutcome(delivery, error);
            if (outcome === 'uncertain' && ownsCache()) {
              patchLinuxDoPost(
                postId,
                (post) => ({ siteExtension: { ...post.siteExtension, interactionUnconfirmed: true } }),
                keys
              );
              if (isCurrent()) notify('互动结果尚未确认，请先核对，勿重复提交');
              markDiagnosticStage(trace, 'apply', {
                source: 'linuxdo',
                requestType: request.type,
                state: 'unconfirmed',
                didDispatch: true,
                serverConfirmed: false,
                reason: 'unconfirmed'
              });
            } else if (outcome === 'failed' && rollback && ownsCache()) {
              patchLinuxDoPost(postId, rollback, keys);
              markDiagnosticStage(trace, 'rollback', {
                source: 'linuxdo',
                requestType: request.type,
                state: 'local',
                localApplied: true,
                isServerRejected: error instanceof HandledMutationError && error.serverRejected,
                reason: normalizeDiagnosticReason(error)
              });
            }
            throw error;
          }
        }
      });
      return success && isCurrent();
    },
    [
      currentViewRef,
      assertWritableTicket,
      cacheKeys,
      currentWritableTicket,
      executeMutation,
      getLinuxDoPost,
      loadLinuxDoInteractionConfig,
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

  const openBoostComposer = useCallback((postId: number) => {
    setBoostEditor((editor) => ({ ...editor, openPostId: postId }));
  }, []);

  const changeBoostContent = useCallback((content: string) => {
    setBoostEditor((editor) =>
      editor.openPostId === undefined
        ? editor
        : { ...editor, drafts: { ...editor.drafts, [editor.openPostId]: content } }
    );
  }, []);

  const submitBoost = useCallback(
    () =>
      boostComposer
        ? mutateLinuxDoPost(boostComposer.postId, { kind: 'create-boost', content: boostComposer.content })
        : Promise.resolve(false),
    [boostComposer, mutateLinuxDoPost]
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
