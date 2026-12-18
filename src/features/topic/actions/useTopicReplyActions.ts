import { nodeSeekTopicActions, yaohuoTopicActions } from '@/sources/topicActionGateway';
import { type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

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
import { withRequestBeforeSend } from '@/platform/network/request';
import { markQueryStale } from '@/platform/query/queryEntry';
import { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { forumWriteReceiptKeys } from '@/platform/query/serverState';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import {
  createEditedReplyUpdater,
  linuxDoEditedReplyFromAction,
  loadLinuxDoReplyEditSource,
  yaohuoReplyDeleteIdentity
} from '@/sources/replyContent';
import { type ReplyWriteReceipt, discourseReplyReceipt, nodeSeekReplyReceipt } from '@/sources/replyReceipt';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import type { ReplyRefreshTarget } from '../model/types';
import { assertReplyAttachmentFiles } from '../replyAttachmentFiles';
import {
  canEditNodeSeekReply,
  canSubmitReplyToTopic,
  removeRepliesForRefresh,
  topicEditReplyActionKey,
  topicReplyActionKey
} from './actionHelpers';
import { askTopicAction, confirmNodeSeekPollReplacement, confirmTopicAction } from './topicActionConfirmation';
import { topicActionDecisionMessage } from './topicActionDecision';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import {
  assertReplyChangeReceipt,
  type TopicWriteDelivery,
  HandledMutationError,
  isLoginRequiredError,
  mutationFailure,
  unconfirmedWriteFailure,
  writeDeliveryOutcome
} from './topicActionDelivery';
import type { TopicWriteContext } from './useTopicSiteRequests';
import type { ReplyCache } from './topicActionRuntime';
import {
  canDeleteTopicReply,
  planConfirmedReplyEdit,
  replyCursorFor,
  replyEditTargetIsCurrent,
  STALE_REPLY_EDIT_MESSAGE,
  topicReplyTargetKey,
  updateReplyCache
} from './topicReplyWriteCache';

async function runReplyChange<Result>({
  queryClient,
  ticket,
  actionKey,
  dialogSignal,
  isCurrent,
  notify,
  send
}: {
  queryClient: QueryClient;
  ticket: WritableSessionTicket;
  actionKey: string;
  dialogSignal: AbortSignal | null;
  isCurrent: () => boolean;
  notify: (message: string) => void;
  send: (delivery: TopicWriteDelivery, assertCurrent: () => void) => Promise<Result>;
}) {
  const { source, identityKey, sessionEpoch } = ticket;
  const receiptKey = forumWriteReceiptKeys.replyChange(source, { identityKey, sessionEpoch, actionKey });
  const awaitingReceipt = queryClient.getQueryData(receiptKey) === 'unconfirmed';
  const assertCurrent = () => {
    if (!isCurrent()) throw new HandledMutationError('回复操作已取消', 'canceled', 'canceled');
  };
  assertCurrent();
  if (awaitingReceipt) {
    const retry = await askTopicAction(
      dialogSignal,
      '上次回复操作结果未知',
      '请先刷新原帖核对。确认仍需提交时再继续。',
      '核对后重试'
    );
    if (!retry) throw new HandledMutationError('已取消重试', 'canceled', 'canceled');
    assertCurrent();
  }
  const delivery: TopicWriteDelivery = { dispatchState: { mayHaveSent: false } };
  try {
    const result = await send(delivery, assertCurrent);
    queryClient.removeQueries({ queryKey: receiptKey, exact: true });
    return result;
  } catch (error) {
    if (writeDeliveryOutcome(delivery, error) === 'uncertain') {
      queryClient.setQueryData(receiptKey, 'unconfirmed');
      const message = '回复操作结果未知，请刷新原帖核对。';
      if (isCurrent()) notify(message);
      throw unconfirmedWriteFailure(error, message);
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

export function useTopicReplyActions({
  assertCurrentReplyEdit,
  active,
  readGateway,
  authenticatedFetcher,
  linuxDoUserAgent,
  requestAccountRecheck,
  openLogin,
  showLinuxDoVerification,
  sessionEpochs,
  ensureWritableSession,
  currentWritableTicket: isWritableSessionTicketCurrent,
  notify,
  siteSessionViewModels,
  topicReplies,
  topicSession,
  executeMutation,
  actionDialogSignal,
  ownsActionVisit,
  decisionFor,
  getReplyComposerIntent,
  assertReplyNotEnded,
  cacheKeys,
  queryClient,
  refreshRepliesAfterWrite,
  materializeNodeSeekPolls,
  runNodeSeekRequest,
  runLinuxDoRequest,
  runYaohuoRequest,
  actionTopic
}: TopicWriteContext) {
  const {
    state: { replyComposerIntent, replyContent, replyFace, replyFiles, replyNotifyAuthor, selectedTopic },
    commands: { composer: topicComposer, topic: topicCommands }
  } = topicSession;

  const editOpenScope =
    actionTopic && isSessionSource(actionTopic.source)
      ? `${topicKey(actionTopic)}:${sessionEpochs[actionTopic.source]}`
      : '';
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
      const ownsFocus = cachedMarkdown ? undefined : ownsActionVisit;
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
            openLogin('linuxdo', errorMessage(error));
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
      ownsActionVisit,
      linuxDoUserAgent,
      requestAccountRecheck,
      openLogin,
      showLinuxDoVerification,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      notify,
      queryClient,
      openReplyEditor,
      siteSessionViewModels,
      topicComposer,
      actionTopic
    ]
  );
  const submitReply = useCallback(
    async (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => {
      const content = snapshot?.markdown ?? replyContent;
      const submittedDraftRevision = topicComposer.getDraftRevision();
      const submittedNodeSeekPolls = snapshot?.pendingNodeSeekPolls || [];
      const trace = beginDiagnosticTrace('reply', replyComposerIntent.kind === 'edit' ? 'edit' : 'submit', {
        ...(actionTopic ? { source: actionTopic.source } : {}),
        contentLength: content.length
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
      if (!content.trim()) {
        notify('请输入回复内容');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      if (actionTopic.source === 'nodeseek') {
        const currentMemberId = String(siteSessionViewModels.nodeseek.currentUser?.id || '').trim();
        const markerIssue = firstNodeSeekStardustIssue(content, currentMemberId);
        if (markerIssue) {
          notify(markerIssue);
          finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'permission_denied' });
          return;
        }
      }
      const actionTopicKey = topicKey(actionTopic);
      const canConfirm = () =>
        ownsActionVisit() &&
        getReplyComposerIntent() === replyComposerIntent &&
        topicComposer.getDraftRevision() === submittedDraftRevision;
      const beforeSend = () => {
        if (!canConfirm()) throw new HandledMutationError('回复确认已取消', 'canceled', 'canceled');
      };
      const confirmReplacement = async (poll: PendingNodeSeekPoll) =>
        canConfirm() && (await confirmNodeSeekPollReplacement(actionDialogSignal(), poll)) && canConfirm();
      const materializePolls = (ticket: WritableSessionTicket, beforeSend: () => void) =>
        materializeNodeSeekPolls({
          content,
          polls: submittedNodeSeekPolls,
          ticket,
          trace,
          confirmReplacement,
          beforeSend
        });
      const settleReply = async (ticket: WritableSessionTicket) => {
        const ownsDraft = () =>
          isWritableSessionTicketCurrent(ticket) &&
          topicCommands.getCurrentKey() === actionTopicKey &&
          getReplyComposerIntent() === replyComposerIntent;
        const complete = () => ownsDraft() && topicComposer.completeSubmission(submittedDraftRevision);
        if (settleSubmission) {
          if (ownsDraft()) await settleSubmission(complete);
        } else complete();
      };
      if (replyComposerIntent.kind === 'edit') {
        const editTarget = replyComposerIntent.target;
        if (actionTopic.source !== 'nodeseek' && !isDiscourseSource(actionTopic.source)) {
          notify('当前来源暂不支持编辑回复');
          finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
          return;
        }
        const edit = { commentId: editTarget.commentId, floor: editTarget.floor, contentMarkdown: content };
        const actionKey = topicEditReplyActionKey(actionTopicKey, editTarget.commentId);
        await executeMutation(actionTopic, {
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
            const { confirmedEdit, sentEditContent } = await runReplyChange({
              queryClient,
              ticket,
              actionKey,
              dialogSignal: actionDialogSignal(),
              notify,
              isCurrent: () => canConfirm() && isWritableSessionTicketCurrent(ticket),
              send: async (replyDelivery, assertCurrent) => {
                const editRepliesKey = cacheKeys(actionTopic, ticket).repliesKey;
                const beforeEditSend = () => {
                  assertCurrent();
                  assertCurrentReplyEdit(editTarget, ticket, actionTopic.source, actionTopic.id, editRepliesKey);
                };
                if (actionTopic.source === 'nodeseek') {
                  const sentEditContent = await materializePolls(ticket, beforeEditSend);
                  const result = await runNodeSeekRequest(
                    nodeSeekTopicActions.editReply({
                      commentId: edit.commentId,
                      content: sentEditContent,
                      csrfToken: ''
                    }),
                    trace,
                    ticket,
                    { beforeSend: beforeEditSend, replyDelivery }
                  );
                  assertReplyChangeReceipt(nodeSeekReplyReceipt(result));
                  return { confirmedEdit: null, sentEditContent };
                }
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
                    beforeSend: beforeEditSend
                  }
                );
                return {
                  confirmedEdit: linuxDoEditedReplyFromAction(result, actionTopic.id, edit.commentId),
                  sentEditContent: edit.contentMarkdown
                };
              }
            });
            return {
              applyResult: async (keys) => {
                const { ticket, replyKeys } = keys;
                if (confirmedEdit) {
                  const { affected, publish } = planConfirmedReplyEdit(queryClient, keys, edit, confirmedEdit);
                  await Promise.all(affected.map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true })));
                  if (!isWritableSessionTicketCurrent(ticket)) return;
                  publish();
                } else {
                  const update = createEditedReplyUpdater(
                    { commentId: edit.commentId, contentMarkdown: sentEditContent },
                    actionTopic.source
                  );
                  for (const repliesKey of replyKeys) {
                    updateReplyCache(queryClient, repliesKey, update);
                    markQueryStale(queryClient, repliesKey);
                  }
                }
                await settleReply(ticket);
              },
              afterSuccess: async () =>
                confirmedEdit !== null ||
                (await refreshRepliesAfterWrite(actionTopic, trace, {
                  kind: 'edited',
                  silent: true,
                  target: { kind: 'comment-id', commentId: editTarget.commentId },
                  contentMarkdown: sentEditContent
                })),
              successMessage: '回复已更新'
            };
          }
        });
        return;
      }
      const target = replyComposerIntent.kind === 'floor' ? replyComposerIntent.target : null;
      if (actionTopic.source === 'yaohuo' && target && !target.authorId) {
        notify('当前楼层缺少用户 id，刷新主题后再试。');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'not_ready' });
        return;
      }
      const files = actionTopic.source === 'yaohuo' && !target ? replyFiles : [];
      const discourseReply = isDiscourseSource(actionTopic.source);
      await executeMutation(actionTopic, {
        actionKey: topicReplyActionKey(actionTopicKey),
        busy: true,
        decision: { action: 'reply' },
        trace,
        task: async (ticket) => {
          const replyOptions =
            actionTopic.source === 'yaohuo'
              ? [
                  target?.floor,
                  target?.authorId,
                  replyFace,
                  files.map(({ name, size, mimeType }) => [name, size, mimeType]),
                  !files.length && replyNotifyAuthor === true
                ]
              : actionTopic.source === 'nodeseek'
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
              (await askTopicAction(
                actionDialogSignal(),
                '上次回复可能已发送',
                '请先刷新原帖核对。仍要重发可能造成重复回复。',
                '仍要重发'
              ));
            if (!confirmed || !canConfirm())
              throw new HandledMutationError('已取消重新发送回复', 'canceled', 'canceled');
          }
          const settleReceipt = submission.begin();
          if (!settleReceipt)
            throw new HandledMutationError('回复提交状态已变化，请先核对原帖。', 'blocked', 'not_ready');
          const replyDelivery: TopicWriteDelivery = { dispatchState: { mayHaveSent: false } };
          const send = async (): Promise<ReplyWriteReceipt> => {
            if (actionTopic.source === 'yaohuo') {
              const result = await runYaohuoRequest(
                yaohuoTopicActions.reply({
                  topicId: actionTopic.id,
                  classId: actionTopic.categoryId,
                  content,
                  face: replyFace,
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
                    if (files.length) assertReplyAttachmentFiles(files);
                  }
                }
              );
              return result.replyReceipt ?? { kind: 'confirmed' };
            }
            if (discourseReply) {
              const result = await runLinuxDoRequest(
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
              return discourseReplyReceipt(result, actionTopic.id);
            }
            const sentContent = await materializePolls(ticket, beforeSend);
            const result = await runNodeSeekRequest(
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
            return nodeSeekReplyReceipt(result, actionTopic.id);
          };
          let receipt: ReplyWriteReceipt;
          try {
            receipt = await send();
            if (receipt.kind === 'rejected') {
              throw new HandledMutationError(receipt.message, 'failure', 'invalid_response', false, true);
            }
            if (receipt.kind === 'unconfirmed') throw new Error(receipt.message);
            settleReceipt('confirmed');
          } catch (error) {
            const outcome = writeDeliveryOutcome(replyDelivery, error);
            settleReceipt(outcome);
            if (outcome === 'uncertain') {
              const failure = mutationFailure(error);
              if (failure.outcome === 'canceled') throw error;
              const message =
                actionTopic.source === 'yaohuo' &&
                files.length &&
                (failure.reason === 'login_required' || failure.reason === 'verification_required')
                  ? '妖火返回登录或访问验证页，回复可能已发送，草稿已保留。请先刷新原帖核对，避免重复回复。'
                  : '回复可能已发送，草稿已保留。请先刷新原帖核对，避免重复回复。';
              if (ownsActionVisit()) notify(message);
              throw unconfirmedWriteFailure(error, message);
            }
            if (error instanceof HandledMutationError && error.outcome === 'failure' && ownsActionVisit())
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
              await settleReply(ticket);
              markQueryStale(queryClient, detailKey);
              replyKeys.forEach((repliesKey) => markQueryStale(queryClient, repliesKey));
            },
            afterSuccess: () =>
              refreshRepliesAfterWrite(actionTopic, trace, {
                kind: 'created',
                createdTarget,
                silent: true
              }).catch(() => false),
            successMessage: (refreshed) =>
              (actionTopic.source === 'nodeseek' || discourseReply || createdTarget) && refreshed === false
                ? '回复已提交，但暂未能显示；请手动刷新，勿重复发送'
                : '回复已提交'
          };
        }
      });
    },
    [
      assertReplyNotEnded,
      assertCurrentReplyEdit,
      actionDialogSignal,
      cacheKeys,
      ownsActionVisit,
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
      siteSessionViewModels.nodeseek.currentUser?.id,
      topicCommands,
      topicComposer,
      isWritableSessionTicketCurrent,
      actionTopic
    ]
  );
  const deleteReplyConfirmed = useCallback(
    async (reply: Reply, trace: DiagnosticTrace, isCurrent: () => boolean) => {
      if (!isCurrent()) {
        finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
        return;
      }
      if (!actionTopic || !canDeleteTopicReply(actionTopic.source, reply, siteSessionViewModels.yaohuo)) {
        notify(actionTopic ? '当前回复不能删除' : '主题尚未加载');
        finishDiagnosticTrace(trace, 'blocked', { reason: actionTopic ? 'permission_denied' : 'not_ready' });
        return;
      }
      if (actionTopic.source === 'nodeseek') {
        notify('NodeSeek 原站没有删除评论入口');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
        return;
      }
      if (actionTopic.source === 'yaohuo' && !reply.deletePath) {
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
        actionTopic.source === 'yaohuo' && !reply.commentId
          ? { kind: 'delete-path', deletePath: reply.deletePath! }
          : { kind: 'comment-id', commentId: reply.commentId! };
      const actionKey = topicDeleteReplyActionKey(actionTopic, refreshTarget);
      const targetPosition = replyCursorFor(
        queryClient.getQueryData<ReplyCache>(cacheKeys(actionTopic).repliesKey),
        refreshTarget
      );
      const patch = () => {
        const { detailKey, replyKeys } = cacheKeys(actionTopic);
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
      await executeMutation(actionTopic, {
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
            dialogSignal: actionDialogSignal(),
            notify,
            isCurrent,
            send: (replyDelivery, beforeSend) =>
              actionTopic.source === 'yaohuo'
                ? runYaohuoRequest(
                    yaohuoTopicActions.deleteReply({
                      deletePath: reply.deletePath || '',
                      expectedTopicId: actionTopic.id,
                      expectedReplyId: reply.commentId,
                      floor: reply.floor,
                      quote: reply.yaohuoDeleteQuote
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
              replyKeys.forEach((repliesKey) => markQueryStale(queryClient, repliesKey));
            },
            afterSuccess: () =>
              refreshRepliesAfterWrite(actionTopic, trace, {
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
      actionDialogSignal,
      cacheKeys,
      executeMutation,
      notify,
      queryClient,
      refreshRepliesAfterWrite,
      runLinuxDoRequest,
      runYaohuoRequest,
      siteSessionViewModels.yaohuo,
      actionTopic
    ]
  );
  const deleteReply = useCallback(
    async (reply: Reply) => {
      const trace = beginDiagnosticTrace('reply', 'delete', actionTopic ? { source: actionTopic.source } : {});
      if (!canDeleteTopicReply(actionTopic?.source, reply, siteSessionViewModels.yaohuo)) {
        notify('当前回复不能删除');
        finishDiagnosticTrace(trace, 'blocked', { reason: 'permission_denied' });
        return;
      }
      const viewer = siteSessionViewModels.yaohuo.currentUser?.id;
      let target = reply;
      let quote = actionTopic?.source === 'yaohuo' ? reply.yaohuoDeleteQuote : undefined;
      if (
        actionTopic?.source === 'yaohuo' &&
        (!quote || !reply.floor || !reply.deletePath || quote.userId !== viewer)
      ) {
        const floor = reply.floor;
        const signal = actionDialogSignal();
        const fresh =
          viewer && floor && reply.commentId && ownsActionVisit()
            ? await readGateway
                .getReplies({
                  source: 'yaohuo',
                  id: actionTopic.id,
                  categoryId: actionTopic.categoryId,
                  order: 'oldest',
                  position: { kind: 'target', target: { floor, commentId: reply.commentId } },
                  signal: signal ?? undefined
                })
                .then(({ items }) =>
                  items.find(
                    (item) => item.floor === floor && item.commentId === reply.commentId && item.authorId === viewer
                  )
                )
                .catch(() => undefined)
            : undefined;
        if (!ownsActionVisit() || signal?.aborted) {
          finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
          return;
        }
        if (!fresh?.deletePath || !fresh.yaohuoDeleteQuote || fresh.yaohuoDeleteQuote.userId !== viewer) {
          notify('无法核对这条回复的删除费用，请刷新评论后重试。');
          finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
          return;
        }
        target = fresh;
        quote = fresh.yaohuoDeleteQuote;
      }
      if (!ownsActionVisit()) {
        finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
        return;
      }
      confirmTopicAction(
        actionDialogSignal(),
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
        () => void deleteReplyConfirmed(target, trace, ownsActionVisit),
        () => finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' })
      );
    },
    [
      actionDialogSignal,
      ownsActionVisit,
      deleteReplyConfirmed,
      actionTopic,
      notify,
      readGateway,
      siteSessionViewModels.yaohuo
    ]
  );
  useEffect(() => {
    if (
      active &&
      actionTopic?.closed &&
      (actionTopic.source !== 'linuxdo' || actionTopic.canCreatePost !== true) &&
      replyComposerIntent.kind !== 'closed' &&
      replyComposerIntent.kind !== 'edit'
    ) {
      detachReplyEdit();
      notify(topicActionDecisionMessage(decisionFor({ action: 'reply' })));
    }
  }, [
    active,
    actionTopic?.canCreatePost,
    actionTopic?.closed,
    actionTopic?.source,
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
