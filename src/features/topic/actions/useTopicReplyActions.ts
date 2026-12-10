import { nodeSeekTopicActions, yaohuoTopicActions } from '@/sources/topicActionGateway';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { TopicSiteRequests } from './useTopicSiteRequests';

import { yaohuoOriginalFloorUrl } from '@/domain/forum/links';
import type { Reply, Topic, TopicDetail } from '@/domain/forum/models';
import { isDiscourseSource, isSessionSource } from '@/domain/forum/sourceCatalog';
import {
  type ComposerSnapshot,
  type ComposerSubmissionSettlement,
  type PendingNodeSeekPoll,
  firstNodeSeekStardustIssue
} from '@/domain/forum/structuredComposer';
import { topicKey } from '@/domain/reader/readerData';
import { nodeSeekUserIdForSession } from '@/domain/session/siteSessionState';
import { type WritableSessionTicket, WritableSessionBlockedError } from '@/domain/session/writableSessionGate';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { errorMessage } from '@/platform/network/errors';
import { RequestCanceledError, withRequestBeforeSend } from '@/platform/network/request';
import { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { forumReplyWindowKeys, forumWriteReceiptKeys } from '@/platform/query/serverState';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import {
  applyEditedReplyContent,
  linuxDoEditedReplyFromAction,
  loadLinuxDoReplyEditSource,
  yaohuoReplyDeleteIdentity
} from '@/sources/replyContent';
import { type ReplyWriteReceipt, discourseReplyReceipt, nodeSeekReplyReceipt } from '@/sources/replyReceipt';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import type { ReplyRefreshCommand, ReplyRefreshTarget } from '../model/types';
import { assertReplyAttachmentFiles } from '../replyAttachmentFiles';
import {
  canEditNodeSeekReply,
  canSubmitReplyToTopic,
  currentTopicActionTopic,
  isNodeSeekActionTopic,
  isYaohuoActionTopic,
  removeRepliesForRefresh,
  replaceConfirmedReplyBody,
  topicEditReplyActionKey,
  topicReplyActionKey,
  updateConfirmedReplyCaches
} from './actionHelpers';
import { confirmNodeSeekPollReplacement, confirmTopicAction } from './topicActionConfirmation';
import { type TopicActionDecisionFor, topicActionDecisionMessage } from './topicActionDecision';
import {
  assertReplyChangeReceipt,
  HandledMutationError,
  isLoginRequiredError,
  isRawUnauthorized,
  mutationFailure,
  replyDeliveryIsUnconfirmed
} from './topicActionDelivery';
import type {
  MutationCompletion,
  ReplyCache,
  ReplyDelivery,
  TopicActionsRuntime,
  TopicWriteControls
} from './topicActionRuntime';
import {
  canDeleteTopicReply,
  replyCursorFor,
  replyEditTargetIsCurrent,
  STALE_REPLY_EDIT_MESSAGE,
  topicReplyTargetKey,
  updateReplyCache
} from './topicReplyWriteCache';

async function runReplyChange({
  queryClient,
  ticket,
  actionKey,
  isCurrent,
  canRetry = isCurrent,
  notify,
  send
}: {
  queryClient: QueryClient;
  ticket: WritableSessionTicket;
  actionKey: string;
  isCurrent: () => boolean;
  canRetry?: () => boolean;
  notify: (message: string) => void;
  send: (delivery: ReplyDelivery, assertCurrent: () => void) => Promise<unknown>;
}) {
  const { source, identityKey, sessionEpoch } = ticket;
  const receiptKey = forumWriteReceiptKeys.replyChange(source, { identityKey, sessionEpoch, actionKey });
  const awaitingReceipt = queryClient.getQueryData(receiptKey) === 'unconfirmed';
  const assertCurrent = () => {
    if (!isCurrent() || (awaitingReceipt && !canRetry()))
      throw new HandledMutationError('回复操作已取消', 'canceled', 'canceled');
  };
  assertCurrent();
  if (awaitingReceipt) {
    const retry = await new Promise<boolean>((resolve) =>
      confirmTopicAction(
        '上次回复操作结果未知',
        '请先刷新原帖核对。确认仍需提交时再继续。',
        '核对后重试',
        () => resolve(true),
        () => resolve(false)
      )
    );
    if (!retry) throw new HandledMutationError('已取消重试', 'canceled', 'canceled');
    assertCurrent();
  }
  const delivery: ReplyDelivery = { dispatchState: { mayHaveSent: false } };
  try {
    await send(delivery, assertCurrent);
    queryClient.removeQueries({ queryKey: receiptKey, exact: true });
  } catch (error) {
    if (replyDeliveryIsUnconfirmed(delivery, error)) {
      queryClient.setQueryData(receiptKey, 'unconfirmed');
      const message = '回复操作结果未知，请刷新原帖核对。';
      if (isCurrent()) notify(message);
      if (isLinuxDoCloudflareError(error)) throw error;
      throw new HandledMutationError(message, 'failure', 'unconfirmed');
    }
    if (isCurrent() && error instanceof HandledMutationError && error.outcome === 'failure') notify(error.message);
    throw error;
  }
}

function topicDeleteReplyActionKey(topic: Topic, target: ReplyRefreshTarget) {
  if (topic.source === 'yaohuo' && target.kind === 'comment-id')
    return 'delete-reply:yaohuo:' + topic.id + ':reply-id:' + target.commentId;
  if (target.kind === 'comment-id') return `delete-reply:${topicKey(topic)}:comment-id:${target.commentId}`;
  try {
    const { topicId, replyId } = yaohuoReplyDeleteIdentity(target.deletePath, topic.id);
    return `delete-reply:yaohuo:${topicId}:reply-id:${replyId}`;
  } catch {
    // Request validation reports malformed links through the mutation's normal error path.
    return `delete-reply:${topicKey(topic)}:delete-path:${target.deletePath}`;
  }
}

type TopicReplyActionsInput = Pick<
  TopicActionsRuntime,
  | 'active'
  | 'openOriginalPage'
  | 'linuxDoUserAgent'
  | 'requestAccountRecheck'
  | 'showLinuxDoVerification'
  | 'sessionEpochs'
  | 'ensureWritableSession'
  | 'isWritableSessionTicketCurrent'
  | 'notify'
  | 'siteSessionViewModels'
  | 'topicDetail'
  | 'topicReplies'
  | 'topicSession'
> &
  TopicSiteRequests &
  Pick<
    TopicWriteControls,
    | 'authenticatedFetcher'
    | 'executeMutation'
    | 'captureConfirmation'
    | 'getReplyComposerIntent'
    | 'assertReplyNotEnded'
    | 'cacheKeys'
  > & {
    decisionFor: TopicActionDecisionFor;
    queryClient: ReturnType<typeof useQueryClient>;
    refreshRepliesAfterWrite(
      topic: TopicDetail,
      trace: DiagnosticTrace,
      command: ReplyRefreshCommand
    ): Promise<boolean>;
  };

export function useTopicReplyActions({
  active,
  openOriginalPage,
  authenticatedFetcher,
  linuxDoUserAgent,
  requestAccountRecheck,
  showLinuxDoVerification,
  sessionEpochs,
  ensureWritableSession,
  isWritableSessionTicketCurrent,
  notify,
  siteSessionViewModels,
  topicDetail,
  topicReplies,
  topicSession,
  executeMutation,
  captureConfirmation,
  decisionFor,
  getReplyComposerIntent,
  assertReplyNotEnded,
  cacheKeys,
  queryClient,
  refreshRepliesAfterWrite,
  materializeNodeSeekPolls,
  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest
}: TopicReplyActionsInput) {
  const {
    state: { replyComposerIntent, replyContent, replyFace, replyFiles, replyNotifyAuthor, selectedTopic },
    commands: { composer: topicComposer, topic: topicCommands }
  } = topicSession;
  const detail = currentTopicActionTopic(topicDetail, selectedTopic);
  const editOpenScope =
    detail && isSessionSource(detail.source) ? `${topicKey(detail)}:${sessionEpochs[detail.source]}` : '';
  const pendingEditOpen = useRef<{ controller: AbortController; commentId: number } | null>(null);
  useLayoutEffect(
    () => () => {
      pendingEditOpen.current?.controller.abort();
      pendingEditOpen.current = null;
    },
    [active, editOpenScope]
  );
  const detachReplyEdit = topicComposer.detachEdit;
  const openReplyEditor = topicComposer.editReply;
  const editReply = useCallback(
    async (reply: Reply) => {
      if (!active) return;
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      if (!actionTopic) {
        notify('主题尚未加载');
        return;
      }
      const { commentId, floor, contentMarkdown: cachedMarkdown } = reply;
      if (!commentId) {
        notify('当前回复缺少评论 id，刷新主题后再试。');
        return;
      }
      if (
        !(actionTopic.source === 'nodeseek'
          ? canEditNodeSeekReply(reply, nodeSeekUserIdForSession(siteSessionViewModels.nodeseek))
          : reply.canEdit)
      ) {
        notify('当前回复不能编辑');
        return;
      }
      if (!cachedMarkdown && actionTopic.source !== 'linuxdo') {
        notify('当前回复缺少原文，刷新主题后再试。');
        return;
      }
      if (!isSessionSource(actionTopic.source)) {
        notify('当前来源不支持写操作');
        return;
      }
      if (pendingEditOpen.current?.commentId === commentId) return;
      pendingEditOpen.current?.controller.abort();
      const request = { commentId, controller: new AbortController() };
      pendingEditOpen.current = request;
      const revision = topicComposer.getDraftRevision();
      const ownsFocus = cachedMarkdown ? undefined : captureConfirmation();
      const { author, authorId, authorUrl, contentHtml, createdAt } = reply;
      const cachedReply = cachedMarkdown ? undefined : { author, authorId, authorUrl, contentHtml, createdAt, floor };
      const ownsRequest = () =>
        pendingEditOpen.current === request &&
        !request.controller.signal.aborted &&
        ownsFocus?.() !== false &&
        topicComposer.getDraftRevision() === revision;
      let ticket: WritableSessionTicket | undefined;
      try {
        const checkedTicket = await ensureWritableSession(actionTopic.source);
        ticket = checkedTicket;
        if (!ownsRequest()) return;
        if (!isWritableSessionTicketCurrent(ticket)) {
          throw new WritableSessionBlockedError('登录状态已变化，请重试', 'stale');
        }
        const privateScope = actionTopic.privateMessageScope;
        if (
          privateScope &&
          (privateScope.identityKey !== ticket.identityKey || privateScope.sessionEpoch !== ticket.sessionEpoch)
        )
          throw new WritableSessionBlockedError('私信所属登录会话已变化', 'stale');
        const target = {
          commentId,
          floor,
          topicId: actionTopic.id,
          ticket: checkedTicket,
          ...(actionTopic.source === 'linuxdo'
            ? { isPrivateMessage: actionTopic.isPrivateMessage === true || Boolean(privateScope) }
            : {})
        };
        const currentReplyMatches = (contentMarkdown: string | undefined) =>
          replyEditTargetIsCurrent(
            { ...target, contentMarkdown, cachedReply },
            checkedTicket,
            actionTopic.source,
            actionTopic.id,
            queryClient.getQueryData<ReplyCache>(cacheKeys(actionTopic, checkedTicket).repliesKey)
          );
        let contentMarkdown = cachedMarkdown;
        if (!contentMarkdown) {
          if (!currentReplyMatches(undefined)) throw new Error(STALE_REPLY_EDIT_MESSAGE);
          contentMarkdown = await loadLinuxDoReplyEditSource({
            topicId: actionTopic.id,
            commentId,
            floor,
            signal: request.controller.signal,
            userAgent: linuxDoUserAgent(),
            fetcher: withRequestBeforeSend(authenticatedFetcher, () => {
              if (!ownsRequest() || !isWritableSessionTicketCurrent(checkedTicket))
                throw new WritableSessionBlockedError('编辑读取已失效', 'stale');
              if (!currentReplyMatches(undefined)) throw new Error(STALE_REPLY_EDIT_MESSAGE);
            })
          });
        }
        if (!ownsRequest() || !isWritableSessionTicketCurrent(ticket)) return;
        if (cachedReply && !currentReplyMatches(contentMarkdown)) throw new Error(STALE_REPLY_EDIT_MESSAGE);
        openReplyEditor({ ...target, contentMarkdown, ...(cachedReply ? { cachedReply } : {}) });
      } catch (error) {
        if (!ownsRequest()) return;
        if (ticket?.source === 'linuxdo' && isWritableSessionTicketCurrent(ticket)) {
          if (isLinuxDoCloudflareError(error) && ownsFocus) {
            showLinuxDoVerification(errorMessage(error), { kind: 'website', isCurrent: ownsFocus });
            return;
          }
          if (isLoginRequiredError(error)) {
            showLinuxDoVerification(errorMessage(error));
            return;
          }
          if (isRawUnauthorized(error) || errorRequiresAccountRecheck(error))
            requestAccountRecheck('linuxdo', ticket.sessionEpoch);
        }
        notify(errorMessage(error));
      } finally {
        if (pendingEditOpen.current === request) pendingEditOpen.current = null;
      }
    },
    [
      active,
      authenticatedFetcher,
      cacheKeys,
      captureConfirmation,
      linuxDoUserAgent,
      requestAccountRecheck,
      showLinuxDoVerification,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      notify,
      queryClient,
      selectedTopic,
      openReplyEditor,
      siteSessionViewModels,
      topicComposer,
      topicDetail
    ]
  );
  const submitReply = useCallback(
    async (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => {
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      const submittedContent = snapshot?.markdown ?? replyContent;
      const submittedDraftRevision = topicComposer.getDraftRevision();
      const submittedNodeSeekPolls = snapshot?.pendingNodeSeekPolls || [];
      const trace = beginDiagnosticTrace('reply', replyComposerIntent.kind === 'edit' ? 'edit' : 'submit', {
        ...(actionTopic ? { source: actionTopic.source } : {}),
        contentLength: submittedContent.length
      });
      if (getReplyComposerIntent().kind === 'closed') {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const canEditDiscourseReply = Boolean(
        actionTopic && isDiscourseSource(actionTopic.source) && replyComposerIntent.kind === 'edit'
      );
      if (!actionTopic || (!canEditDiscourseReply && !canSubmitReplyToTopic(actionTopic))) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      if (snapshot?.validationIssues.length) {
        notify(snapshot.validationIssues[0]!.message);
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      if (!submittedContent.trim()) {
        notify('请输入回复内容');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      if (isNodeSeekActionTopic(actionTopic)) {
        const currentMemberId = String(siteSessionViewModels.nodeseek.currentUser?.id || '').trim();
        const markerIssue = firstNodeSeekStardustIssue(submittedContent, currentMemberId);
        if (markerIssue) {
          notify(markerIssue);
          finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'permission_denied' });
          return;
        }
      }
      const actionTopicKey = topicKey(actionTopic);
      const ownsConfirmation = captureConfirmation();
      let requiresLiveConfirmation = false;
      const canConfirm = () =>
        ownsConfirmation() &&
        getReplyComposerIntent() === replyComposerIntent &&
        topicComposer.getDraftRevision() === submittedDraftRevision;
      const acceptConfirmation = () => {
        if (!canConfirm()) return false;
        requiresLiveConfirmation = true;
        return true;
      };
      const beforeSend = () => {
        if (requiresLiveConfirmation && !ownsConfirmation())
          throw new HandledMutationError('回复确认已取消', 'canceled', 'canceled');
      };
      const confirmReplacement = async (poll: PendingNodeSeekPoll) =>
        canConfirm() && (await confirmNodeSeekPollReplacement(poll)) && acceptConfirmation();
      const settleReply = async (ticket: WritableSessionTicket) => {
        const complete = () => {
          if (
            !isWritableSessionTicketCurrent(ticket) ||
            topicCommands.getCurrentKey() !== actionTopicKey ||
            getReplyComposerIntent() !== replyComposerIntent
          )
            return false;
          return topicComposer.completeSubmission(settleSubmission ? undefined : submittedDraftRevision);
        };
        if (
          !isWritableSessionTicketCurrent(ticket) ||
          topicCommands.getCurrentKey() !== actionTopicKey ||
          getReplyComposerIntent() !== replyComposerIntent
        )
          return;
        if (settleSubmission) await settleSubmission(complete);
        else complete();
      };
      if (replyComposerIntent.kind === 'edit') {
        const editTarget = replyComposerIntent.target;
        if (!isNodeSeekActionTopic(actionTopic) && !isDiscourseSource(actionTopic.source)) {
          notify('当前来源暂不支持编辑回复');
          finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
          return;
        }
        const edit = { ...editTarget, contentMarkdown: submittedContent };
        const actionKey = topicEditReplyActionKey(actionTopicKey, editTarget.commentId);
        await executeMutation(actionTopic as TopicDetail, {
          actionKey,
          busy: true,
          decision: {
            action: 'edit',
            objectAllowed: true,
            targetPresent: Boolean(editTarget.commentId && editTarget.contentMarkdown)
          },
          editTarget,
          trace,
          task: async (ticket) => {
            let sentEditContent = edit.contentMarkdown;
            let confirmedEdit: Reply | null = null;
            const completion: MutationCompletion = {
              applyResult: async ({ detailKey, replyKeys, repliesReadPlanScope, quotedReplyKey, ticket }) => {
                if (confirmedEdit) {
                  const body = confirmedEdit;
                  const replaceBody = (items: Reply[]) =>
                    replaceConfirmedReplyBody(items, edit.commentId, body, edit.contentMarkdown);
                  const windowKeys = forumReplyWindowKeys(queryClient, detailKey, repliesReadPlanScope);
                  const containsEdit = (items: Reply[]) => items.some((reply) => reply.commentId === edit.commentId);
                  const affected = windowKeys.filter((queryKey) =>
                    queryClient.getQueryData<ReplyCache>(queryKey)?.pages.some((page) => containsEdit(page.items))
                  );
                  if (containsEdit(queryClient.getQueryData<TopicDetail>(detailKey)?.replies ?? []))
                    affected.push(detailKey);
                  const quoteKey = body.floor === edit.floor ? quotedReplyKey : undefined;
                  if (quoteKey && queryClient.getQueryData<Reply>(quoteKey)?.commentId === edit.commentId)
                    affected.push(quoteKey);
                  // Older reads can finish after the write. Cancel the affected cached windows before publishing.
                  await Promise.all(affected.map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true })));
                  if (!isWritableSessionTicketCurrent(ticket)) return;
                  updateConfirmedReplyCaches(queryClient, windowKeys, replaceBody, quoteKey);
                  queryClient.setQueryData<TopicDetail>(
                    detailKey,
                    (cached) => {
                      if (!cached) return undefined;
                      const replies = replaceBody(cached.replies);
                      return replies === cached.replies ? undefined : { ...cached, replies };
                    },
                    { updatedAt: queryClient.getQueryState(detailKey)?.dataUpdatedAt }
                  );
                  void queryClient.invalidateQueries({ queryKey: detailKey, exact: true, refetchType: 'none' });
                } else {
                  replyKeys.forEach((repliesKey) => {
                    updateReplyCache(queryClient, repliesKey, (replies) =>
                      applyEditedReplyContent(
                        replies,
                        { ...edit, contentMarkdown: sentEditContent },
                        actionTopic.source
                      )
                    );
                    void queryClient.invalidateQueries({ queryKey: repliesKey, exact: true, refetchType: 'none' });
                  });
                }
                await settleReply(ticket);
              },
              afterSuccess: async () =>
                confirmedEdit !== null ||
                (await refreshRepliesAfterWrite(actionTopic as TopicDetail, trace, {
                  kind: 'edited',
                  silent: true,
                  target: { kind: 'comment-id', commentId: editTarget.commentId },
                  contentMarkdown: sentEditContent
                })),
              successMessage: '回复已更新'
            };
            await runReplyChange({
              queryClient,
              ticket,
              actionKey,
              notify,
              isCurrent: () =>
                getReplyComposerIntent() === replyComposerIntent &&
                topicComposer.getDraftRevision() === submittedDraftRevision &&
                isWritableSessionTicketCurrent(ticket),
              canRetry: canConfirm,
              send: async (replyDelivery, assertCurrent) => {
                if (isNodeSeekActionTopic(actionTopic)) {
                  sentEditContent = await materializeNodeSeekPolls({
                    content: edit.contentMarkdown,
                    polls: submittedNodeSeekPolls,
                    ticket,
                    trace,
                    confirmReplacement,
                    beforeSend: assertCurrent
                  });
                  const result = await runNodeSeekRequest(
                    nodeSeekTopicActions.editReply({
                      commentId: edit.commentId,
                      content: sentEditContent,
                      csrfToken: ''
                    }),
                    trace,
                    ticket,
                    { beforeSend: assertCurrent, replyDelivery }
                  );
                  assertReplyChangeReceipt(nodeSeekReplyReceipt(result));
                  return;
                }
                const editRepliesKey = cacheKeys(actionTopic as TopicDetail, ticket).repliesKey;
                const result = await runLinuxDoRequest(
                  {
                    type: 'edit-post',
                    postId: edit.commentId,
                    content: edit.contentMarkdown,
                    originalContent: editTarget.contentMarkdown
                  },
                  trace,
                  ticket,
                  {
                    replyDelivery,
                    replyChangeTopicId: actionTopic.id,
                    replyTopic: actionTopic,
                    editedReply: editTarget,
                    beforeSend: () => {
                      assertCurrent();
                      if (
                        replyEditTargetIsCurrent(
                          editTarget,
                          ticket,
                          actionTopic.source,
                          actionTopic.id,
                          queryClient.getQueryData<ReplyCache>(editRepliesKey)
                        )
                      ) {
                        return;
                      }
                      detachReplyEdit(editTarget);
                      notify(STALE_REPLY_EDIT_MESSAGE);
                      throw new HandledMutationError(STALE_REPLY_EDIT_MESSAGE, 'blocked', 'permission_denied');
                    }
                  }
                );
                confirmedEdit = linuxDoEditedReplyFromAction(result, actionTopic.id, edit.commentId);
              }
            });
            return completion;
          }
        });
        return;
      }
      const floorTarget = replyComposerIntent.kind === 'floor' ? replyComposerIntent.target : null;
      if (isYaohuoActionTopic(actionTopic) && floorTarget && !floorTarget.authorId) {
        notify('当前楼层缺少用户 id，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      const content = submittedContent;
      const face = replyFace;
      const target = floorTarget;
      const files = isYaohuoActionTopic(actionTopic) && !target ? replyFiles : [];
      const discourseReply = isDiscourseSource(actionTopic.source);
      await executeMutation(actionTopic as TopicDetail, {
        actionKey: topicReplyActionKey(actionTopicKey),
        busy: true,
        decision: { action: 'reply' },
        trace,
        task: async (ticket) => {
          const replyOptions = isYaohuoActionTopic(actionTopic)
            ? [
                target?.floor,
                target?.authorId,
                face,
                files.map(({ name, size, mimeType }) => [name, size, mimeType]),
                !files.length && replyNotifyAuthor === true
              ]
            : isNodeSeekActionTopic(actionTopic)
              ? [target?.floor, target?.author, submittedNodeSeekPolls.map(({ fingerprint }) => fingerprint)]
              : target
                ? [target.floor]
                : undefined;
          const submission = prepareForumReplySubmission(
            queryClient,
            ticket.source,
            {
              identityKey: ticket.identityKey,
              sessionEpoch: ticket.sessionEpoch,
              targetKey: topicReplyTargetKey(actionTopic, null)
            },
            content,
            replyOptions
          );
          if (submission.phase === 'uncertain') {
            const confirmed =
              canConfirm() &&
              (await new Promise<boolean>((resolve) =>
                confirmTopicAction(
                  '上次回复可能已发送',
                  '请先刷新原帖核对。仍要重发可能造成重复回复。',
                  '仍要重发',
                  () => resolve(true),
                  () => resolve(false)
                )
              ));
            if (!confirmed || !acceptConfirmation())
              throw new HandledMutationError('已取消重新发送回复', 'canceled', 'canceled');
          }
          const settleReceipt = submission.begin();
          if (!settleReceipt)
            throw new HandledMutationError('回复提交状态已变化，请先核对原帖。', 'blocked', 'not_ready');
          const replyDelivery: ReplyDelivery = { dispatchState: { mayHaveSent: false } };
          let sentContent = content;
          const send = async () => {
            if (isYaohuoActionTopic(actionTopic)) {
              return runYaohuoRequest(
                yaohuoTopicActions.reply({
                  topicId: actionTopic.id,
                  classId: actionTopic.categoryId,
                  content,
                  face,
                  replyFloor: target?.floor,
                  toUserId: target?.authorId,
                  notifyTopicAuthor: files.length ? undefined : replyNotifyAuthor,
                  files
                }),
                trace,
                ticket,
                {
                  kind: 'reply',
                  delivery: replyDelivery,
                  beforeSend: () => {
                    beforeSend();
                    if (files.length) {
                      if (!ownsConfirmation() || getReplyComposerIntent() !== replyComposerIntent)
                        throw new RequestCanceledError();
                      assertReplyAttachmentFiles(files);
                    }
                  }
                }
              );
            }
            if (discourseReply) {
              return runLinuxDoRequest(
                {
                  type: 'reply',
                  topicId: actionTopic.id,
                  content,
                  replyToPostNumber: target?.floor
                },
                trace,
                ticket,
                {
                  beforeSend: () => {
                    assertReplyNotEnded();
                    beforeSend();
                  },
                  replyTopic: actionTopic,
                  replyDelivery
                }
              );
            }
            sentContent = await materializeNodeSeekPolls({
              content,
              polls: submittedNodeSeekPolls,
              ticket,
              trace,
              confirmReplacement,
              beforeSend
            });
            return runNodeSeekRequest(
              nodeSeekTopicActions.reply({
                postId: actionTopic.id,
                content: sentContent,
                replyTarget: target,
                csrfToken: ''
              }),
              trace,
              ticket,
              { beforeSend, replyDelivery }
            );
          };
          let receipt: ReplyWriteReceipt;
          try {
            const result = await send();
            receipt = isNodeSeekActionTopic(actionTopic)
              ? nodeSeekReplyReceipt(result, actionTopic.id)
              : discourseReply
                ? discourseReplyReceipt(result, actionTopic.id)
                : { kind: 'confirmed' };
            if (receipt.kind === 'rejected') {
              throw new HandledMutationError(receipt.message, 'failure', 'invalid_response', false, true);
            }
            if (receipt.kind === 'unconfirmed') throw new Error(receipt.message);
            settleReceipt('confirmed');
          } catch (error) {
            const uncertain = replyDeliveryIsUnconfirmed(replyDelivery, error);
            if (error instanceof HandledMutationError && error.serverConfirmed) settleReceipt('confirmed');
            else settleReceipt(uncertain ? 'uncertain' : 'failed');
            if (uncertain) {
              const failure = mutationFailure(error);
              if (failure.outcome === 'canceled') throw error;
              const message =
                isYaohuoActionTopic(actionTopic) &&
                files.length &&
                (failure.reason === 'login_required' || failure.reason === 'verification_required')
                  ? '妖火返回登录或访问验证页，回复可能已发送，草稿已保留。请先刷新原帖核对，避免重复回复。'
                  : '回复可能已发送，草稿已保留。请先刷新原帖核对，避免重复回复。';
              if (ownsConfirmation()) notify(message);
              if (isLinuxDoCloudflareError(error)) throw error;
              throw new HandledMutationError(message, 'failure', 'unconfirmed');
            }
            if (error instanceof HandledMutationError && error.outcome === 'failure' && ownsConfirmation())
              notify(error.message);
            throw error;
          }
          if (receipt.kind === 'enqueued') {
            return {
              applyResult: ({ ticket }) => settleReply(ticket),
              successMessage: receipt.message
            };
          }
          const createdTarget = receipt.target;
          return {
            applyResult: async ({ detailKey, replyKeys, ticket }) => {
              if (!discourseReply) await settleReply(ticket);
              void queryClient.invalidateQueries({ queryKey: detailKey, exact: true, refetchType: 'none' });
              replyKeys.forEach(
                (repliesKey) =>
                  void queryClient.invalidateQueries({ queryKey: repliesKey, exact: true, refetchType: 'none' })
              );
            },
            afterSuccess: async ({ ticket }) => {
              const refresh = refreshRepliesAfterWrite(actionTopic as TopicDetail, trace, {
                kind: 'created',
                createdTarget,
                silent: true
              });
              if (!discourseReply) return refresh;
              // The confirmed floor can load while the editor checks for newer typing.
              const [windowResult] = await Promise.allSettled([refresh, settleReply(ticket)]);
              return windowResult.status === 'fulfilled' && windowResult.value;
            },
            successMessage: (refreshed) =>
              (isNodeSeekActionTopic(actionTopic) || discourseReply) && refreshed === false
                ? '回复已提交，但暂未能显示；请手动刷新，勿重复发送'
                : '回复已提交'
          };
        }
      });
    },
    [
      assertReplyNotEnded,
      cacheKeys,
      captureConfirmation,
      detachReplyEdit,
      executeMutation,
      materializeNodeSeekPolls,
      notify,
      queryClient,
      refreshRepliesAfterWrite,
      replyComposerIntent,
      getReplyComposerIntent,
      replyContent,
      replyFace,
      replyFiles,
      replyNotifyAuthor,
      runLinuxDoRequest,
      runNodeSeekRequest,
      runYaohuoRequest,
      selectedTopic,
      siteSessionViewModels.nodeseek.currentUser?.id,
      topicCommands,
      topicComposer,
      topicDetail,
      isWritableSessionTicketCurrent
    ]
  );
  const deleteReplyConfirmed = useCallback(
    async (reply: Reply, trace: DiagnosticTrace, isCurrent: () => boolean) => {
      if (!isCurrent()) {
        finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
        return;
      }
      const actionTopic = currentTopicActionTopic(topicDetail, selectedTopic);
      if (!actionTopic || !canDeleteTopicReply(actionTopic.source, reply, siteSessionViewModels.yaohuo)) {
        notify(actionTopic ? '当前回复不能删除' : '主题尚未加载');
        finishDiagnosticTrace(trace, 'blocked', { reason: actionTopic ? 'permission_denied' : 'not_ready' });
        return;
      }
      if (isNodeSeekActionTopic(actionTopic)) {
        notify('NodeSeek 原站没有删除评论入口');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
        return;
      }
      if (isYaohuoActionTopic(actionTopic) && !reply.deletePath) {
        notify('当前回复缺少删除链接，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      if (isDiscourseSource(actionTopic.source) && !reply.commentId) {
        notify('当前回复缺少评论 id，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      const refreshTarget: ReplyRefreshTarget =
        isYaohuoActionTopic(actionTopic) && !reply.commentId
          ? { kind: 'delete-path', deletePath: reply.deletePath! }
          : { kind: 'comment-id', commentId: reply.commentId! };
      const actionKey = topicDeleteReplyActionKey(actionTopic, refreshTarget);
      const targetPosition = replyCursorFor(
        queryClient.getQueryData<ReplyCache>(cacheKeys(actionTopic as TopicDetail).repliesKey),
        refreshTarget
      );
      const patch = () => {
        const { detailKey, replyKeys } = cacheKeys(actionTopic as TopicDetail);
        replyKeys.forEach((repliesKey) =>
          updateReplyCache(queryClient, repliesKey, (replies) => removeRepliesForRefresh(replies, refreshTarget))
        );
        queryClient.setQueryData<TopicDetail>(detailKey, (current) =>
          current
            ? {
                ...current,
                ...(typeof current.replyCount === 'number' ? { replyCount: Math.max(0, current.replyCount - 1) } : {}),
                replies: removeRepliesForRefresh(current.replies, refreshTarget)
              }
            : current
        );
      };
      await executeMutation(actionTopic as TopicDetail, {
        actionKey,
        busy: true,
        decision: { action: 'delete', reply },
        trace,
        isCurrent,
        task: async (ticket) => {
          await runReplyChange({
            queryClient,
            ticket,
            actionKey,
            notify,
            isCurrent,
            send: (replyDelivery, beforeSend) =>
              isYaohuoActionTopic(actionTopic)
                ? runYaohuoRequest(
                    yaohuoTopicActions.deleteReply({
                      deletePath: reply.deletePath || '',
                      expectedTopicId: actionTopic.id,
                      expectedReplyId: reply.commentId
                    }),
                    trace,
                    ticket,
                    { kind: 'delete-reply', delivery: replyDelivery, beforeSend }
                  )
                : runLinuxDoRequest(
                    {
                      type: 'delete-post',
                      postId: reply.commentId || 0
                    },
                    trace,
                    ticket,
                    { replyDelivery, beforeSend, replyChangeTopicId: actionTopic.id }
                  )
          });
          return {
            applyResult: ({ replyKeys }) => {
              patch();
              replyKeys.forEach(
                (repliesKey) =>
                  void queryClient.invalidateQueries({ queryKey: repliesKey, exact: true, refetchType: 'none' })
              );
            },
            afterSuccess: () =>
              refreshRepliesAfterWrite(actionTopic as TopicDetail, trace, {
                kind: 'deleted',
                silent: true,
                target: refreshTarget,
                ...(targetPosition ? { position: targetPosition } : {})
              }),
            successMessage: '回复已删除'
          };
        }
      });
    },
    [
      cacheKeys,
      executeMutation,
      notify,
      queryClient,
      refreshRepliesAfterWrite,
      runLinuxDoRequest,
      runYaohuoRequest,
      siteSessionViewModels.yaohuo,
      selectedTopic,
      topicDetail
    ]
  );
  const deleteReply = useCallback(
    (reply: Reply) => {
      const trace = beginDiagnosticTrace('reply', 'delete', detail ? { source: detail.source } : {});
      if (!canDeleteTopicReply(detail?.source, reply, siteSessionViewModels.yaohuo)) {
        notify('当前回复不能删除');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'permission_denied' });
        return;
      }
      const quote = detail?.source === 'yaohuo' ? reply.yaohuoDeleteQuote : undefined;
      if (
        detail?.source === 'yaohuo' &&
        (!quote || !reply.deletePath || quote.userId !== siteSessionViewModels.yaohuo.currentUser?.id)
      ) {
        if (openOriginalPage) openOriginalPage(yaohuoOriginalFloorUrl(detail, reply.floor));
        else notify('请在原站查看删除费用并确认。');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const isCurrent = captureConfirmation();
      confirmTopicAction(
        '删除回复',
        quote
          ? '删除此回复将扣除 ' +
              quote.money +
              ' ' +
              quote.currency +
              ' 和 ' +
              quote.experience +
              ' 经验。' +
              (quote.attachments ? '同时删除 ' + quote.attachments + ' 个附件。' : '')
          : '确认删除这条回复？',
        '删除',
        () => void deleteReplyConfirmed(reply, trace, isCurrent),
        () => finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' })
      );
    },
    [captureConfirmation, deleteReplyConfirmed, detail, notify, openOriginalPage, siteSessionViewModels.yaohuo]
  );
  useEffect(() => {
    if (
      active &&
      detail?.closed &&
      (detail.source !== 'linuxdo' || detail.canCreatePost !== true) &&
      replyComposerIntent.kind !== 'closed' &&
      replyComposerIntent.kind !== 'edit'
    ) {
      detachReplyEdit();
      notify(topicActionDecisionMessage(decisionFor({ action: 'reply' })));
    }
  }, [
    active,
    detail?.canCreatePost,
    detail?.closed,
    detail?.source,
    decisionFor,
    detachReplyEdit,
    notify,
    replyComposerIntent.kind
  ]);
  useEffect(() => {
    if (replyComposerIntent.kind !== 'edit') return;
    const target = replyComposerIntent.target;
    if (
      !selectedTopic ||
      target.topicId !== selectedTopic.id ||
      target.ticket.source !== selectedTopic.source ||
      !isWritableSessionTicketCurrent(target.ticket) ||
      !topicReplies.some(
        (reply) =>
          reply.commentId === target.commentId &&
          (selectedTopic.source === 'nodeseek'
            ? canEditNodeSeekReply(reply, nodeSeekUserIdForSession(siteSessionViewModels.nodeseek))
            : reply.canEdit === true)
      )
    ) {
      detachReplyEdit(target);
    }
  }, [
    isWritableSessionTicketCurrent,
    replyComposerIntent,
    selectedTopic,
    sessionEpochs,
    siteSessionViewModels,
    topicReplies,
    detachReplyEdit
  ]);
  return { editReply, submitReply, deleteReply };
}
