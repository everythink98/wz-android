import { projectQueryData } from '@/platform/query/queryEntry';
import { authenticatedReadAt } from '@/domain/forum/readPlan';
import type { TopicDetail } from '@/domain/forum/models';
import {
  applyBookmarkToTopic,
  applyInteractionToReplies,
  applyInteractionToTopic,
  applyNodeSeekCollectionToTopic,
  type InteractionType,
  nodeSeekInteractionFields,
  topicActionStateKey
} from '@/domain/forum/topicActionState';
import { topicKey } from '@/domain/forum/entityKeys';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { type RequestDispatchState } from '@/platform/network/request';
import { type NodeSeekTopicAction, nodeSeekTopicActions, yaohuoTopicActions } from '@/sources/topicActionGateway';
import { nodeSeekInteractionReceipt } from '@/sources/topicInteractions';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { useCallback } from 'react';
import { siteBookmarkActionKey, siteBookmarkNeedsRead } from './actionHelpers';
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

function updateBookmarkCache(
  queryClient: QueryClient,
  queryKey: QueryKey,
  active: boolean,
  bookmarkId: number | undefined,
  confirmedTarget: string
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
  currentWritableTicket,
  actionDialogSignal,
  assertWritableTicket,
  executeMutation,
  actionPhase,
  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest,
  queryClient,
  actionTopic
}: TopicMutationTools &
  SiteActionRequests &
  Pick<TopicActionsRuntime, 'readGateway' | 'topicDetail' | 'topicReplies'> &
  Pick<TopicWriteControls, 'assertWritableTicket' | 'currentWritableTicket' | 'actionPhase'> &
  Pick<TopicActionScope, 'actionTopic' | 'actionDialogSignal'>) {
  const settleNodeSeekInteraction = useCallback(
    async ({
      action,
      checking,
      request,
      trace,
      ticket,
      dispatchState,
      verifyOperation,
      verify
    }: {
      action: InteractionType | 'collection';
      checking: boolean;
      request: NodeSeekTopicAction<'interaction'>;
      trace: DiagnosticTrace;
      ticket: WritableSessionTicket;
      dispatchState: RequestDispatchState;
      verifyOperation: 'topic' | 'replies';
      verify: (ticket: WritableSessionTicket) => Promise<ReturnType<typeof nodeSeekInteractionReceipt>>;
    }) => {
      if (checking) {
        const plan = readGateway.getReadPlan('nodeseek', verifyOperation);
        if (!authenticatedReadAt(plan, ticket.sessionEpoch)) throw new Error('登录状态暂时无法确认，请稍后核对');
        const confirmed = await verify(ticket);
        assertWritableTicket(ticket);
        if (!confirmed) throw new Error('原站仍未返回可核对的状态');
        return confirmed;
      }
      try {
        const data = await runNodeSeekRequest(request, trace, ticket, { dispatchState });
        const confirmed = nodeSeekInteractionReceipt(data, action);
        if (!confirmed) throw new Error('NodeSeek 未确认本次操作');
        return confirmed;
      } catch (error) {
        const receipt = writeDeliveryOutcome({ dispatchState }, error);
        if (receipt === 'uncertain') {
          if (currentWritableTicket(ticket)) notify('结果待核对。再次点击此操作可读取原站状态。');
          throw new TopicWriteFailure(receipt, unconfirmedWriteFailure(error, '结果待核对'));
        }
        if (error instanceof HandledMutationError && currentWritableTicket(ticket)) notify(error.message);
        throw new TopicWriteFailure(receipt, error);
      }
    },
    [assertWritableTicket, currentWritableTicket, notify, readGateway, runNodeSeekRequest]
  );
  const interactOnNodeSeek = useCallback(
    async (type: InteractionType, commentId?: number) => {
      const trace = beginDiagnosticTrace('topic', 'interaction', {
        source: actionTopic.source,
        action: type
      });
      if (!commentId) {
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
      const [activeField, countField] = nodeSeekInteractionFields[type];
      const checking = actionPhase(actionKey) === 'awaiting-read';
      await executeMutation(actionTopic, {
        intent: checking ? 'verify' : 'write',
        actionKey,
        busy: false,
        decision: { action: 'like', interaction: type, target: target ?? undefined },
        trace,
        task: async (ticket, delivery, keys) => {
          const confirmed = await settleNodeSeekInteraction({
            dispatchState: delivery.dispatchState,
            action: type,
            checking,
            request: nodeSeekTopicActions.interact({ type, commentId }),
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
            receipt: checking ? 'checked' : 'confirmed',
            applyResult: () => {
              const patch = { commentId, type, ...confirmed };
              projectQueryData<TopicDetail>(
                queryClient,
                keys.detailKey,
                (current) => applyInteractionToTopic(current, patch),
                actionKey
              );
              updateReplyWindows(queryClient, keys, (replies) => applyInteractionToReplies(replies, patch), actionKey);
            },
            successMessage: checking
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
      actionPhase,
      queryClient,
      actionTopic
    ]
  );
  const collectOnNodeSeekSite = useCallback(async () => {
    const trace = beginDiagnosticTrace('topic', 'collection', { source: actionTopic.source });
    if (actionTopic.source !== 'nodeseek') {
      finishDiagnosticTrace(trace, 'blocked', { reason: 'unsupported' });
      return;
    }

    const collected = Boolean(actionTopic.collected);
    const actionKey = siteBookmarkActionKey(actionTopic);
    const checking = actionPhase(actionKey) === 'awaiting-read';
    await executeMutation(actionTopic, {
      intent: checking ? 'verify' : 'write',
      actionKey,
      busy: false,
      decision: { action: 'bookmark' },
      trace,
      task: async (ticket, delivery, { detailKey }) => {
        const confirmed = await settleNodeSeekInteraction({
          dispatchState: delivery.dispatchState,
          action: 'collection',
          checking,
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
          receipt: checking ? 'checked' : 'confirmed',
          applyResult: () =>
            projectQueryData<TopicDetail>(
              queryClient,
              detailKey,
              (current) =>
                applyNodeSeekCollectionToTopic(current, { collected: confirmed.active, count: confirmed.count }),
              actionKey
            ),
          successMessage: checking ? '已核对原站收藏状态' : confirmed.active ? '收藏已提交' : '已取消收藏'
        };
      }
    });
  }, [executeMutation, queryClient, readGateway, settleNodeSeekInteraction, actionPhase, actionTopic]);
  const setSiteBookmark = useCallback(
    async (source: 'yaohuo' | 'linuxdo') => {
      const trace = beginDiagnosticTrace('topic', source === 'yaohuo' ? 'favorite' : 'bookmark', {
        source: actionTopic.source
      });
      if (actionTopic.source !== source) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'unsupported' });
        return;
      }

      const bookmarked = Boolean(actionTopic.bookmarked);
      const actionKey = siteBookmarkActionKey(actionTopic);
      const checking = siteBookmarkNeedsRead(actionTopic) || actionPhase(actionKey) === 'awaiting-read';
      await executeMutation(actionTopic, {
        intent: checking ? 'verify' : 'write',
        actionKey,
        busy: false,
        decision: { action: 'bookmark' },
        trace,
        task: async (ticket, delivery, { detailKey }) => {
          if (checking) {
            const plan = readGateway.getReadPlan(source, 'topic');
            if (!authenticatedReadAt(plan, ticket.sessionEpoch)) throw new Error('登录状态暂时无法确认，请稍后核对');
            let current: Pick<TopicDetail, 'bookmarked' | 'bookmarkId'> | null = null;
            if (source === 'yaohuo') {
              const signal = actionDialogSignal();
              if (!signal) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
              const result = await readGateway.getTopicExtras(
                { source, id: actionTopic.id, title: actionTopic.title },
                signal,
                { plan, trace }
              );
              if (signal.aborted) throw new HandledMutationError('操作已取消', 'canceled', 'canceled');
              if (result.source === source) current = result.favorite;
            } else {
              const detail = await readGateway.getTopic({ source, id: actionTopic.id, topic: actionTopic });
              if (detail.source === source && detail.id === actionTopic.id) current = detail;
            }
            if (current?.bookmarked === undefined || (current.bookmarked && !current.bookmarkId))
              throw new Error(
                source === 'yaohuo' ? '妖火仍未确认原站收藏状态' : '当前收藏记录不完整，请稍后刷新主题后再试。'
              );
            const { bookmarked: active, bookmarkId } = current;
            return {
              receipt: 'checked' as const,
              applyResult: () => {
                updateBookmarkCache(queryClient, detailKey, active, bookmarkId, actionKey);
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
              { delivery }
            );
            bookmarkId = result.bookmarkId;
          }
          return {
            receipt: 'confirmed',
            applyResult: () =>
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
      actionPhase,
      readGateway,
      runLinuxDoRequest,
      runYaohuoRequest,
      actionDialogSignal,
      currentWritableTicket,
      notify
    ]
  );
  const favoriteOnYaohuoSite = useCallback(() => setSiteBookmark('yaohuo'), [setSiteBookmark]);
  const bookmarkOnDiscourseSite = useCallback(() => setSiteBookmark('linuxdo'), [setSiteBookmark]);
  return { bookmarkOnDiscourseSite, collectOnNodeSeekSite, favoriteOnYaohuoSite, interactOnNodeSeek };
}
