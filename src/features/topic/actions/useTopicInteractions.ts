import { projectQueryData } from '@/platform/query/queryEntry';
import { authenticatedReadAt } from '@/domain/forum/readPlan';
import { isRecord } from '@/domain/forum/html';
import type { Topic, TopicDetail } from '@/domain/forum/models';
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
import { nodeSeekInteractionReceipt } from '@/sources/topicInteractions';
import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { siteBookmarkActionKey, siteBookmarkNeedsRead } from './actionHelpers';
import { forumWrites } from '@/platform/query/forumWrites';
import {
  HandledMutationError,
  TopicWriteFailure,
  unconfirmedWriteFailure,
  writeDeliveryOutcome
} from './topicActionDelivery';
import type {
  TopicMutationTools,
  TopicActionsRuntime,
  TopicWriteControls,
  TopicActionScope
} from './topicActionRuntime';
import type { SiteActionRequests } from './useTopicSiteRequests';

import { updateReplyWindows } from '../model/topicReplyViews';

function toggleBookmarkOptimistically(
  queryClient: ReturnType<typeof useQueryClient>,
  detailKey: QueryKey,
  bookmarked: boolean,
  topic: Pick<TopicDetail, 'bookmarkId'>
) {
  updateBookmarkCache(queryClient, detailKey, !bookmarked, bookmarked ? undefined : topic.bookmarkId);
  return () => updateBookmarkCache(queryClient, detailKey, bookmarked, topic.bookmarkId);
}

function updateBookmarkCache(
  queryClient: ReturnType<typeof useQueryClient>,
  queryKey: QueryKey,
  active: boolean,
  bookmarkId: number | undefined,
  confirmedTarget?: string
) {
  projectQueryData<TopicDetail>(
    queryClient,
    queryKey,
    (current) => applyBookmarkToTopic(current, { bookmarked: active, bookmarkId }),
    confirmedTarget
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

  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest,
  queryClient,
  actionTopic
}: TopicMutationTools &
  SiteActionRequests &
  Pick<TopicActionsRuntime, 'readGateway' | 'topicDetail' | 'topicReplies'> &
  Pick<TopicWriteControls, 'assertWritableTicket' | 'currentWritableTicket' | 'needsActionCheck'> &
  Pick<TopicActionScope, 'actionTopic'>) {
  const updateInteraction = useCallback(
    (actionTopic: Topic, patch: Parameters<typeof applyInteractionToTopic>[1], confirmedTarget?: string) => {
      const keys = cacheKeys(actionTopic);
      projectQueryData<TopicDetail>(
        queryClient,
        keys.detailKey,
        (current) => applyInteractionToTopic(current, patch),
        confirmedTarget
      );
      updateReplyWindows(queryClient, keys, (replies) => applyInteractionToReplies(replies, patch), confirmedTarget);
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
      dispatchState,
      verifyOperation,
      verify
    }: {
      action: InteractionType | 'collection';
      actionKey: string;
      request: NodeSeekTopicAction<'interaction'>;
      trace: DiagnosticTrace;
      ticket: WritableSessionTicket;
      dispatchState: RequestDispatchState;
      verifyOperation: 'topic' | 'replies';
      verify: (ticket: WritableSessionTicket) => Promise<ReturnType<typeof nodeSeekInteractionReceipt>>;
    }) => {
      const checks = forumWrites(queryClient, ticket).interactions;
      const token = checks.snapshot().get(actionKey);
      if (token) {
        const plan = readGateway.getReadPlan('nodeseek', verifyOperation);
        if (!authenticatedReadAt(plan, ticket.sessionEpoch)) throw new Error('登录状态暂时无法确认，请稍后核对');
        const confirmed = await verify(ticket);
        assertWritableTicket(ticket);
        if (checks.snapshot().get(actionKey) !== token)
          throw new HandledMutationError('互动状态已变化', 'stale', 'stale');
        if (!confirmed) throw new Error('原站仍未返回可核对的状态');
        checks.confirm(actionKey, token);
        return { confirmed, checked: true };
      }
      try {
        const data = await runNodeSeekRequest(request, trace, ticket, { dispatchState, notifyFailure: false });
        const confirmed = nodeSeekInteractionReceipt(data, action);
        if (!confirmed) throw new Error('NodeSeek 未确认本次操作');
        return { confirmed, checked: false };
      } catch (error) {
        const receipt = writeDeliveryOutcome({ dispatchState }, error);
        if (receipt === 'uncertain') {
          checks.mark(actionKey);
          if (currentWritableTicket(ticket)) notify('结果待核对。再次点击此操作可读取原站状态。');
          throw new TopicWriteFailure(receipt, unconfirmedWriteFailure(error, '结果待核对'));
        }
        if (error instanceof HandledMutationError && currentWritableTicket(ticket)) notify(error.message);
        throw new TopicWriteFailure(receipt, error);
      }
    },
    [assertWritableTicket, currentWritableTicket, notify, queryClient, readGateway, runNodeSeekRequest]
  );
  const interactOnNodeSeek = useCallback(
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
      const target =
        topicDetail?.commentId === commentId ? topicDetail : topicReplies.find((item) => item?.commentId === commentId);
      if (actionTopic.source !== 'nodeseek') {
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
        return;
      }
      const actionKey = topicActionStateKey({ topicKey: topicKey(actionTopic), targetId: commentId, action: type });
      const patch = { commentId, type, mode: 'add' as const };
      const [activeField, countField] = nodeSeekInteractionFields[type];
      const checking = needsActionCheck(actionKey);
      await executeMutation(actionTopic, {
        intent: checking ? 'verify' : 'write',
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
              updateInteraction(actionTopic, patch);
              return () =>
                updateInteraction(actionTopic, {
                  ...patch,
                  confirmed: { active: target?.[activeField], count: target?.[countField] }
                });
            },

        task: async (ticket, delivery) => {
          const { confirmed, checked } = await settleNodeSeekInteraction({
            dispatchState: delivery.dispatchState,
            action: type,
            actionKey,
            request: nodeSeekTopicActions.interact({ type, commentId, active: false }),
            trace,
            ticket,
            verifyOperation: commentId === actionTopic.commentId ? 'topic' : 'replies',
            verify: async ({ identityKey, sessionEpoch }) => {
              const nodeSeekVerification = { identityKey, sessionEpoch, commentId };
              const fresh =
                commentId === actionTopic.commentId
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
            receipt: checked ? 'checked' : 'confirmed',
            applyResult: () => {
              updateInteraction(actionTopic, { ...patch, confirmed }, actionKey);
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
      readGateway,
      settleNodeSeekInteraction,
      topicDetail,
      topicReplies,
      needsActionCheck,
      updateInteraction,
      actionTopic
    ]
  );
  const collectOnNodeSeekSite = useCallback(async () => {
    const trace = beginDiagnosticTrace('topic', 'collection', actionTopic ? { source: actionTopic.source } : {});
    if (actionTopic?.source !== 'nodeseek') {
      finishDiagnosticTrace(trace, 'blocked', { reason: 'unsupported' });
      return;
    }

    const collected = Boolean(actionTopic.collected);
    const patch = (
      detailKey: QueryKey,
      update: Parameters<typeof applyNodeSeekCollectionToTopic>[1],
      confirmedTarget?: string
    ) => {
      projectQueryData<TopicDetail>(
        queryClient,
        detailKey,
        (current) => applyNodeSeekCollectionToTopic(current, update),
        confirmedTarget
      );
    };
    const actionKey = siteBookmarkActionKey(actionTopic);
    const checking = needsActionCheck(actionKey);
    await executeMutation(actionTopic, {
      intent: checking ? 'verify' : 'write',
      actionKey,
      busy: false,
      decision: { action: 'bookmark' },
      trace,
      applyOptimistic: checking
        ? undefined
        : ({ detailKey }) => {
            patch(detailKey, { collected: !collected });
            return () => patch(detailKey, { collected: actionTopic.collected, count: actionTopic.collectionCount });
          },
      task: async (ticket, delivery) => {
        const { confirmed, checked } = await settleNodeSeekInteraction({
          dispatchState: delivery.dispatchState,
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
          receipt: checked ? 'checked' : 'confirmed',
          applyResult: ({ detailKey }) =>
            patch(detailKey, { collected: confirmed.active, count: confirmed.count }, actionKey),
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

      const bookmarked = Boolean(actionTopic.bookmarked);
      const actionKey = siteBookmarkActionKey(actionTopic);
      const checking = siteBookmarkNeedsRead(actionTopic) || needsActionCheck(actionKey);
      if (source === 'yaohuo' && bookmarked && !actionTopic.bookmarkId) {
        notify('当前收藏记录不完整，请刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source, reason: 'not_ready' });
        return;
      }
      await executeMutation(actionTopic, {
        intent: checking ? 'verify' : 'write',
        actionKey,
        busy: false,
        decision: { action: 'bookmark', targetPresent: checking || !bookmarked || Boolean(actionTopic.bookmarkId) },
        trace,
        applyOptimistic: checking
          ? undefined
          : ({ detailKey }) => toggleBookmarkOptimistically(queryClient, detailKey, bookmarked, actionTopic),
        task: async (ticket, delivery) => {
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
              receipt: 'checked' as const,
              applyResult: ({ detailKey }) => {
                updateBookmarkCache(queryClient, detailKey, current.bookmarked === true, current.bookmarkId, actionKey);
              },
              successMessage: '已核对原站收藏状态'
            };
          }
          let bookmarkId: number | undefined;
          if (source === 'yaohuo') {
            const categoryId = actionTopic.categoryId;
            if (!bookmarked && !categoryId) throw new Error('原站未确认妖火主题版块，请刷新后重试');
            try {
              const receipt = await runYaohuoRequest(
                bookmarked && actionTopic.bookmarkId
                  ? yaohuoTopicActions.removeFavorite({ favoriteId: actionTopic.bookmarkId })
                  : yaohuoTopicActions.favorite({ topicId: actionTopic.id, classId: categoryId ?? '' }),
                trace,
                ticket,
                { delivery }
              );
              if (!bookmarked && !receipt.favoriteId) throw new Error('妖火未确认收藏记录');
              bookmarkId = receipt.favoriteId;
            } catch (error) {
              const receipt = writeDeliveryOutcome(delivery, error);
              if (receipt === 'uncertain') {
                if (currentWritableTicket(ticket)) notify('收藏结果待核对。再次点击可读取原站状态。');
                throw new TopicWriteFailure(
                  receipt,
                  new HandledMutationError('收藏结果待核对', 'failure', 'unconfirmed')
                );
              }
              if (error instanceof HandledMutationError && currentWritableTicket(ticket)) notify(error.message);
              throw new TopicWriteFailure(receipt, error);
            }
          } else {
            const result = await runLinuxDoRequest(
              {
                type: 'set-bookmark',
                targetId: actionTopic.id,
                targetType: 'Topic',
                active: !bookmarked,
                bookmarkId: actionTopic.bookmarkId
              },
              trace,
              ticket,
              {
                interactionReceipt: {
                  delivery,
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
            receipt: 'confirmed',
            applyResult: ({ detailKey }) =>
              updateBookmarkCache(queryClient, detailKey, !bookmarked, bookmarked ? undefined : bookmarkId, actionKey),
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

      runLinuxDoRequest,
      runYaohuoRequest,
      currentWritableTicket,
      notify
    ]
  );
  const favoriteOnYaohuoSite = useCallback(() => setSiteBookmark('yaohuo'), [setSiteBookmark]);
  const bookmarkOnDiscourseSite = useCallback(() => setSiteBookmark('linuxdo'), [setSiteBookmark]);
  return { bookmarkOnDiscourseSite, collectOnNodeSeekSite, favoriteOnYaohuoSite, interactOnNodeSeek };
}
