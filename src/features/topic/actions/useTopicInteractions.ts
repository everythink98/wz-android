import { canToggleDiscourseLike } from '@/domain/forum/discourseReactions';
import { isRecord } from '@/domain/forum/html';
import type { TopicDetail } from '@/domain/forum/models';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import {
  applyBookmarkToTopic,
  applyInteractionToReplies,
  applyInteractionToTopic,
  applyNodeSeekCollectionToTopic,
  discourseBookmarkIdFromActionResult,
  type InteractionType,
  nodeSeekInteractionFields,
  topicActionStateKey
} from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/reader/readerData';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { type RequestDispatchState } from '@/platform/network/request';
import { type NodeSeekTopicAction, nodeSeekTopicActions, yaohuoTopicActions } from '@/sources/topicActionGateway';
import { discourseLikeReceipt, discoursePostFields, nodeSeekInteractionReceipt } from '@/sources/topicInteractions';
import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { isNodeSeekActionTopic, siteBookmarkActionKey, siteBookmarkNeedsRead } from './actionHelpers';
import { nodeSeekInteractionCheckKey, nodeSeekInteractionChecks } from './nodeSeekInteractionChecks';
import { type TopicWriteDelivery, HandledMutationError, writeDeliveryOutcome } from './topicActionDelivery';
import type { TopicWriteContext } from './useTopicSiteRequests';

import { updateReplyCache } from './topicReplyWriteCache';

function toggleBookmarkOptimistically(
  queryClient: ReturnType<typeof useQueryClient>,
  detailKey: QueryKey,
  bookmarked: boolean,
  detail: TopicDetail
) {
  updateBookmarkCache(queryClient, detailKey, !bookmarked, bookmarked ? undefined : detail.bookmarkId);
  return () => updateBookmarkCache(queryClient, detailKey, bookmarked, detail.bookmarkId);
}

function updateBookmarkCache(
  queryClient: ReturnType<typeof useQueryClient>,
  queryKey: QueryKey,
  active: boolean,
  bookmarkId?: number
) {
  queryClient.setQueryData<TopicDetail>(
    queryKey,
    (current) => applyBookmarkToTopic(current || null, { bookmarked: active, bookmarkId }) || current
  );
}

export function useTopicInteractions({
  readGateway,
  notify,
  topicDetail,
  topicReplies,
  cacheKeys,
  currentWritableTicket,
  assertWritableTicket,
  executeMutation,
  needsActionCheck,
  setUnknownAction,
  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest,
  queryClient,
  actionTopic
}: TopicWriteContext) {
  const updateInteraction = useCallback(
    (actionTopic: TopicDetail, patch: Parameters<typeof applyInteractionToTopic>[1]) => {
      const { detailKey, replyKeys } = cacheKeys(actionTopic);
      const apply = (nextPatch: Parameters<typeof applyInteractionToTopic>[1]) => {
        queryClient.setQueryData<TopicDetail>(
          detailKey,
          (current) => applyInteractionToTopic(current || null, nextPatch) || current
        );
        replyKeys.forEach((repliesKey) =>
          updateReplyCache(queryClient, repliesKey, (replies) => applyInteractionToReplies(replies, nextPatch))
        );
      };
      apply(patch);
      return () => apply({ ...patch, mode: patch.mode === 'add' ? 'remove' : 'add' });
    },
    [cacheKeys, queryClient]
  );
  const settleNodeSeekInteraction = useCallback(
    async ({
      action,
      actionKey,
      request,
      trace,
      ticket,
      verifyOperation,
      verify
    }: {
      action: InteractionType | 'collection';
      actionKey: string;
      request: NodeSeekTopicAction;
      trace: DiagnosticTrace;
      ticket: WritableSessionTicket;
      verifyOperation: 'topic' | 'replies';
      verify: (ticket: WritableSessionTicket) => Promise<ReturnType<typeof nodeSeekInteractionReceipt>>;
    }) => {
      const checkKey = nodeSeekInteractionCheckKey(ticket.identityKey, actionKey);
      if (nodeSeekInteractionChecks.snapshot().has(checkKey)) {
        const plan = readGateway.getReadPlan('nodeseek', verifyOperation);
        if (
          plan.state !== 'ready' ||
          plan.lane !== 'authenticated' ||
          plan.cacheScope !== `authenticated:${ticket.sessionEpoch}`
        )
          throw new Error('登录状态暂时无法确认，请稍后核对');
        const confirmed = await verify(ticket);
        assertWritableTicket(ticket);
        if (!confirmed) throw new Error('原站仍未返回可核对的状态');
        nodeSeekInteractionChecks.set(checkKey, false);
        return { confirmed, checked: true };
      }
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      try {
        const data = await runNodeSeekRequest(request, trace, ticket, { dispatchState, notifyFailure: false });
        const confirmed = nodeSeekInteractionReceipt(data, action);
        if (!confirmed) throw new Error('NodeSeek 未确认本次操作');
        return { confirmed, checked: false };
      } catch (error) {
        if (writeDeliveryOutcome({ dispatchState }, error) === 'uncertain') {
          nodeSeekInteractionChecks.set(checkKey, true);
          if (currentWritableTicket(ticket)) notify('结果待核对。再次点击此操作可读取原站状态。');
          throw new HandledMutationError('结果待核对', 'failure', 'unconfirmed');
        }
        if (error instanceof HandledMutationError && currentWritableTicket(ticket)) notify(error.message);
        throw error;
      }
    },
    [assertWritableTicket, currentWritableTicket, notify, readGateway, runNodeSeekRequest]
  );
  const interact = useCallback(
    async (type: InteractionType, commentId?: number) => {
      const trace = beginDiagnosticTrace('topic', 'interaction', {
        ...(actionTopic ? { source: actionTopic.source } : {}),
        action: type
      });
      if (!actionTopic || !commentId) {
        notify('当前内容缺少评论 id，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const target = [topicDetail, ...topicReplies].find((item) => item?.commentId === commentId);
      if (isDiscourseSource(actionTopic.source)) {
        const actionKey = topicActionStateKey({ topicKey: topicKey(actionTopic), targetId: commentId, action: 'like' });
        const checking = needsActionCheck(actionKey);
        if (type !== 'like' || (!checking && !canToggleDiscourseLike(target))) {
          notify(type === 'like' ? '当前帖子不能点赞' : '当前来源暂不支持此操作');
          finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
          return;
        }
        const desired = !Boolean(target?.liked);
        const patch = {
          commentId,
          type: 'like' as const,
          mode: desired ? ('add' as const) : ('remove' as const),
          reactionId: 'heart'
        };
        await executeMutation(actionTopic as TopicDetail, {
          actionKey,
          busy: false,
          decision: {
            action: 'like',
            actionKey,
            interaction: 'like',
            objectAllowed: checking || canToggleDiscourseLike(target),
            target: target || undefined,
            targetPresent: Boolean(commentId)
          },
          trace,
          applyOptimistic: checking ? undefined : () => updateInteraction(actionTopic as TopicDetail, patch),

          task: async (ticket) => {
            if (checking) {
              const result = await runLinuxDoRequest({ type: 'get-post', postId: commentId }, trace, ticket);
              const post = discoursePostFields(result);
              if (
                !isRecord(result) ||
                String(result.topic_id) !== actionTopic.id ||
                post?.commentId !== commentId ||
                post.liked === undefined
              )
                throw new Error('原站仍未确认该帖子的点赞状态');
              return {
                applyResult: () => {
                  setUnknownAction(actionKey, false);
                  updateInteraction(actionTopic as TopicDetail, {
                    ...patch,
                    confirmed: { active: post.liked, count: post.likeCount }
                  });
                },
                successMessage: '已核对原站点赞状态'
              };
            }
            const result = await runLinuxDoRequest(
              {
                type: 'set-like',
                postId: commentId,
                active: desired
              },
              trace,
              ticket,
              {
                interactionReceipt: {
                  key: actionKey,
                  accepts: (body, status) => {
                    return Boolean(discourseLikeReceipt(body, commentId, desired, status));
                  }
                }
              }
            );
            const count = discoursePostFields(result)?.likeCount;
            return {
              applyResult: () => {
                void updateInteraction(
                  actionTopic as TopicDetail,
                  count === undefined
                    ? patch
                    : {
                        ...patch,
                        confirmed: { active: desired, count }
                      }
                );
              },
              successMessage: desired ? '点赞已提交' : '已取消点赞'
            };
          }
        });
        return;
      }
      if (!isNodeSeekActionTopic(actionTopic)) {
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
        return;
      }
      const actionKey = topicActionStateKey({ topicKey: topicKey(actionTopic), targetId: commentId, action: type });
      const patch = { commentId, type, mode: 'add' as const };
      const [activeField, countField] = nodeSeekInteractionFields[type];
      const checking = needsActionCheck(actionKey);
      await executeMutation(actionTopic as TopicDetail, {
        actionKey,
        busy: false,
        decision: {
          action: 'like',
          actionKey,
          alreadyComplete: !checking && target?.[activeField] === true,
          interaction: type,
          objectAllowed: checking || target?.canLike !== false,
          target: target || undefined,
          targetPresent: Boolean(commentId)
        },
        trace,
        applyOptimistic: checking
          ? undefined
          : () => {
              updateInteraction(actionTopic as TopicDetail, patch);
              return () =>
                updateInteraction(actionTopic as TopicDetail, {
                  ...patch,
                  confirmed: { active: target?.[activeField], count: target?.[countField] }
                });
            },

        task: async (ticket) => {
          const { confirmed, checked } = await settleNodeSeekInteraction({
            action: type,
            actionKey,
            request: nodeSeekTopicActions.interact({ type, commentId, active: false }),
            trace,
            ticket,
            verifyOperation: commentId === (actionTopic as TopicDetail).commentId ? 'topic' : 'replies',
            verify: async ({ identityKey, sessionEpoch }) => {
              const nodeSeekVerification = { identityKey, sessionEpoch, commentId };
              const fresh =
                commentId === (actionTopic as TopicDetail).commentId
                  ? await readGateway.getTopic({ source: 'nodeseek', id: actionTopic.id, nodeSeekVerification })
                  : (
                      await readGateway.getReplies({
                        source: 'nodeseek',
                        id: actionTopic.id,
                        nodeSeekVerification,
                        order: 'oldest',
                        position: {
                          kind: 'target',
                          target: { commentId, floor: target && 'floor' in target ? target.floor : undefined }
                        }
                      })
                    ).items.find((reply) => reply.commentId === commentId);
              const active = fresh?.commentId === commentId ? fresh[activeField] : undefined;
              return typeof active === 'boolean' ? { active, count: fresh?.[countField] } : undefined;
            }
          });
          return {
            applyResult: () => {
              void updateInteraction(actionTopic as TopicDetail, { ...patch, confirmed });
            },
            successMessage: checked
              ? '已核对原站状态'
              : type === 'upvote'
                ? '点赞已提交'
                : type === 'like'
                  ? '加鸡腿请求已提交'
                  : '反对已提交'
          };
        }
      });
    },
    [
      executeMutation,
      notify,
      runLinuxDoRequest,
      readGateway,
      settleNodeSeekInteraction,
      topicDetail,
      topicReplies,
      needsActionCheck,
      setUnknownAction,
      updateInteraction,
      actionTopic
    ]
  );
  const collectOnNodeSeekSite = useCallback(async () => {
    const trace = beginDiagnosticTrace('topic', 'collection', actionTopic ? { source: actionTopic.source } : {});
    if (!isNodeSeekActionTopic(actionTopic)) {
      finishDiagnosticTrace(trace, 'blocked', { reason: 'unsupported' });
      return;
    }
    const actionDetail = actionTopic as TopicDetail;
    const collected = Boolean(actionDetail.collected);
    const patch = (detailKey: QueryKey, update: Parameters<typeof applyNodeSeekCollectionToTopic>[1]) => {
      queryClient.setQueryData<TopicDetail>(
        detailKey,
        (current) => applyNodeSeekCollectionToTopic(current || null, update) || current
      );
    };
    const actionKey = siteBookmarkActionKey(actionTopic);
    const checking = needsActionCheck(actionKey);
    await executeMutation(actionDetail, {
      actionKey,
      busy: false,
      decision: { action: 'bookmark' },
      trace,
      applyOptimistic: checking
        ? undefined
        : ({ detailKey }) => {
            patch(detailKey, { collected: !collected });
            return () => patch(detailKey, { collected: actionDetail.collected, count: actionDetail.collectionCount });
          },
      task: async (ticket) => {
        const { confirmed, checked } = await settleNodeSeekInteraction({
          action: 'collection',
          actionKey,
          request: nodeSeekTopicActions.collect({ postId: actionTopic.id, collected }),
          trace,
          ticket,
          verifyOperation: 'topic',
          verify: async ({ identityKey, sessionEpoch }) => {
            const fresh = await readGateway.getTopic({
              source: 'nodeseek',
              id: actionTopic.id,
              nodeSeekVerification: { identityKey, sessionEpoch }
            });
            return fresh.id === actionTopic.id && typeof fresh.collected === 'boolean'
              ? { active: fresh.collected, count: fresh.collectionCount }
              : undefined;
          }
        });
        return {
          applyResult: ({ detailKey }) => patch(detailKey, { collected: confirmed.active, count: confirmed.count }),
          successMessage: checked ? '已核对原站收藏状态' : confirmed.active ? '收藏已提交' : '已取消收藏'
        };
      }
    });
  }, [executeMutation, queryClient, readGateway, settleNodeSeekInteraction, needsActionCheck, actionTopic]);
  const setSiteBookmark = useCallback(
    async (source: 'yaohuo' | 'linuxdo') => {
      const trace = beginDiagnosticTrace(
        'topic',
        source === 'yaohuo' ? 'favorite' : 'bookmark',
        actionTopic ? { source: actionTopic.source } : {}
      );
      if (actionTopic?.source !== source) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'unsupported' });
        return;
      }
      const actionDetail = actionTopic as TopicDetail;
      const bookmarked = Boolean(actionDetail.bookmarked);
      const actionKey = siteBookmarkActionKey(actionTopic);
      const checking = siteBookmarkNeedsRead(actionDetail) || needsActionCheck(actionKey);
      if (source === 'yaohuo' && bookmarked && !actionDetail.bookmarkId) {
        notify('当前收藏记录不完整，请刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source, reason: 'not_ready' });
        return;
      }
      await executeMutation(actionDetail, {
        actionKey,
        busy: false,
        decision: { action: 'bookmark', targetPresent: checking || !bookmarked || Boolean(actionDetail.bookmarkId) },
        trace,
        applyOptimistic: checking
          ? undefined
          : ({ detailKey }) => toggleBookmarkOptimistically(queryClient, detailKey, bookmarked, actionDetail),
        task: async (ticket) => {
          if (checking) {
            if (source === 'linuxdo') {
              const plan = readGateway.getReadPlan(source, 'topic');
              if (plan.state !== 'ready' || plan.lane !== 'authenticated')
                throw new Error('登录状态暂时无法确认，请稍后核对');
            }
            const current = await readGateway.getTopic({ source, id: actionTopic.id, topic: actionTopic });
            if (
              current.source !== source ||
              current.id !== actionTopic.id ||
              current.bookmarked === undefined ||
              (current.bookmarked && current.bookmarkId === undefined)
            )
              throw new Error(
                source === 'yaohuo' ? '妖火仍未确认原站收藏状态' : '当前收藏记录不完整，请稍后刷新主题后再试。'
              );
            return {
              applyResult: ({ detailKey }) => {
                updateBookmarkCache(queryClient, detailKey, current.bookmarked === true, current.bookmarkId);
                setUnknownAction(actionKey, false);
              },
              successMessage: '已核对原站收藏状态'
            };
          }
          let bookmarkId: number | undefined;
          if (source === 'yaohuo') {
            const categoryId = actionTopic.categoryId;
            if (!bookmarked && !categoryId) throw new Error('原站未确认妖火主题版块，请刷新后重试');
            const delivery: TopicWriteDelivery = { dispatchState: { mayHaveSent: false } };
            try {
              const receipt = await runYaohuoRequest(
                bookmarked && actionDetail.bookmarkId
                  ? yaohuoTopicActions.removeFavorite({ favoriteId: actionDetail.bookmarkId })
                  : yaohuoTopicActions.favorite({ topicId: actionTopic.id, classId: categoryId ?? '' }),
                trace,
                ticket,
                { kind: 'favorite', delivery }
              );
              if (!bookmarked && !receipt.favoriteId) throw new Error('妖火未确认收藏记录');
              bookmarkId = receipt.favoriteId;
            } catch (error) {
              if (writeDeliveryOutcome(delivery, error) === 'uncertain') {
                setUnknownAction(actionKey, true);
                if (currentWritableTicket(ticket)) notify('收藏结果待核对。再次点击可读取原站状态。');
                throw new HandledMutationError('收藏结果待核对', 'failure', 'unconfirmed');
              }
              if (error instanceof HandledMutationError && currentWritableTicket(ticket)) notify(error.message);
              throw error;
            }
          } else {
            const result = await runLinuxDoRequest(
              {
                type: 'set-bookmark',
                targetId: actionTopic.id,
                targetType: 'Topic',
                active: !bookmarked,
                bookmarkId: actionDetail.bookmarkId
              },
              trace,
              ticket,
              {
                interactionReceipt: {
                  key: actionKey,
                  accepts: (body) =>
                    bookmarked
                      ? isRecord(body) && (body.success === 'OK' || body.success === true)
                      : discourseBookmarkIdFromActionResult(body) !== undefined
                }
              }
            );
            bookmarkId = discourseBookmarkIdFromActionResult(result);
          }
          return {
            applyResult: ({ detailKey }) =>
              updateBookmarkCache(queryClient, detailKey, !bookmarked, bookmarked ? undefined : bookmarkId),
            successMessage: bookmarked ? '已取消收藏' : '收藏已提交'
          };
        }
      });
    },
    [
      actionTopic,
      executeMutation,
      queryClient,
      needsActionCheck,
      readGateway,
      setUnknownAction,
      runLinuxDoRequest,
      runYaohuoRequest,
      currentWritableTicket,
      notify
    ]
  );
  const favoriteOnYaohuoSite = useCallback(() => setSiteBookmark('yaohuo'), [setSiteBookmark]);
  const bookmarkOnDiscourseSite = useCallback(() => setSiteBookmark('linuxdo'), [setSiteBookmark]);
  return { bookmarkOnDiscourseSite, collectOnNodeSeekSite, favoriteOnYaohuoSite, interact };
}
