import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { isDiscourseSource, isSessionSource, sourceSupportsTopicAction } from '@/domain/forum/sourceCatalog';
import { yaohuoFileBytePolicy } from '@/domain/forum/topicComposer';
import { topicKey } from '@/domain/reader/readerData';
import { accountSessionIdentityKey } from '@/domain/session/siteSessionState';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { withPickedAttachmentCopies } from '@/platform/media/pickedAttachmentCopies';
import { errorMessage } from '@/platform/network/errors';
import { RequestCanceledError, type UploadProgressEvent, withRequestBeforeSend } from '@/platform/network/request';
import { createUploadReceiptAttempt, useUploadReceiptLock } from '@/platform/query/forumReplyUpload';
import { forumWrites } from '@/platform/query/forumWrites';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import {
  MAX_YAOHUO_VIDEO_UPLOAD_BYTES,
  normalizeYaohuoVideoAsset,
  YAOHUO_REPLY_FILE_LIMIT,
  type YaohuoReplyFile
} from '@/sources/composerGateway';
import { uploadHostedForumMedia, uploadLinuxDoReplyImage } from '@/sources/composerMedia';
import {
  MAX_REPLY_IMAGE_UPLOAD_BYTES,
  normalizeReplyImageAsset,
  replyImageMarkupForSource
} from '@/sources/imageUpload';
import { isNodeImageApiKeyExpiredError, NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE } from '@/sources/nodeImageUploadAccess';
import { confirmUploadRetry, confirmVideoCompatibility } from '@/ui/composer/UploadFeedback';
import { focusManager } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  reclaimOrphanedReplyFiles,
  removeReplyAttachmentFiles,
  stageReplyAttachmentFile
} from '../replyAttachmentFiles';
import { canSubmitReplyToTopic, topicReplyActionKey } from './actionHelpers';
import { HandledMutationError, TopicWriteFailure } from './topicActionDelivery';
import { topicReplyTargetKey } from './replyTarget';
import type {
  TopicMutationTools,
  ReplyEditingTools,
  TopicActionsRuntime,
  TopicWriteControls
} from './topicActionRuntime';
import type { TopicSiteRequests } from './useTopicSiteRequests';

type ReplyMediaUpload = {
  controller: AbortController;
  phase: 'preparing' | 'picking' | 'uploading';
};

export function useTopicReplyMedia(
  {
    active,
    isRouteFocused,
    siteSessionViewModels,
    sessionEpochs,
    topicSession,
    notify,
    ensureWritableSession,
    actionTopic,
    queryClient,
    topicReplies,
    ensureNodeImageApiKey,
    linuxDoUserAgent,
    fetcher,
    reject401Fetcher,
    currentWritableTicket,
    assertWritableTicket,
    assertCurrentReplyEdit,
    assertReplyNotEnded,
    cacheKeys,
    executeMutation,
    getReplyComposerIntent,
    runLinuxDoRequest
  }: TopicMutationTools &
    ReplyEditingTools &
    Pick<TopicActionsRuntime, 'isRouteFocused' | 'ensureNodeImageApiKey' | 'fetcher'> &
    Pick<TopicWriteControls, 'assertWritableTicket'> &
    Pick<TopicSiteRequests, 'runLinuxDoRequest'>,
  actionBusy: boolean
) {
  const {
    state: { replyComposerIntent, selectedTopic },
    commands: { composer: topicComposer }
  } = topicSession;
  const replyDismissal = topicComposer.dismissal;
  const replyUpload = useRef<ReplyMediaUpload | null>(null);
  const [replyUploadProgress, setReplyUploadProgress] = useState<UploadProgressEvent>();
  const [replyFilePickerPending, setReplyFilePickerPending] = useState(false);
  const cancelReplyUpload = useCallback(() => replyUpload.current?.controller.abort(), []);
  useLayoutEffect(
    () => cancelReplyUpload,
    [cancelReplyUpload, replyComposerIntent, selectedTopic?.id, selectedTopic?.source]
  );
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (!focused && replyUpload.current?.phase !== 'picking') cancelReplyUpload();
      }),
    [cancelReplyUpload]
  );
  useEffect(() => {
    const pickerOwnsFocus = replyUpload.current?.phase === 'picking' && isRouteFocused();
    if (!active && !pickerOwnsFocus) cancelReplyUpload();
  }, [active, cancelReplyUpload, isRouteFocused]);
  const replyUploadUncertain = useUploadReceiptLock(
    actionTopic && isSessionSource(actionTopic.source)
      ? forumWrites(queryClient, {
          source: actionTopic.source,
          identityKey: accountSessionIdentityKey(siteSessionViewModels[actionTopic.source]),
          sessionEpoch: sessionEpochs[actionTopic.source]
        })
      : undefined,
    actionTopic
      ? topicReplyTargetKey(actionTopic, replyComposerIntent.kind === 'edit' ? replyComposerIntent.target : null)
      : undefined
  );
  const replyFiles = topicSession.state.replyFiles;
  const stagedFiles = useRef(replyFiles);
  useEffect(() => {
    if (selectedTopic?.source === 'yaohuo') reclaimOrphanedReplyFiles();
  }, [selectedTopic?.source]);
  useEffect(() => {
    const retained = new Set(replyFiles.map((file) => file.uri));
    const removed = stagedFiles.current.filter((file) => !retained.has(file.uri));
    if (removed.length) removeReplyAttachmentFiles(removed);
    stagedFiles.current = replyFiles;
  }, [replyFiles]);
  useEffect(
    () => () => {
      if (stagedFiles.current.length) removeReplyAttachmentFiles(stagedFiles.current);
    },
    []
  );
  const pickReplyFiles = useCallback(async () => {
    const intent = getReplyComposerIntent();
    if (
      !active ||
      actionBusy ||
      replyUpload.current ||
      replyDismissal.isClosing() ||
      intent.kind !== 'new' ||
      actionTopic?.source !== 'yaohuo'
    )
      return;
    const maxFiles = YAOHUO_REPLY_FILE_LIMIT - replyFiles.length;
    if (maxFiles <= 0) {
      notify('妖火文件回复最多选择 9 个附件');
      return;
    }
    const controller = new AbortController();
    const operation: ReplyMediaUpload = { controller, phase: 'preparing' };
    replyUpload.current = operation;
    setReplyFilePickerPending(true);
    const copies: YaohuoReplyFile[] = [];
    let accepted = false;
    try {
      const ticket = await ensureWritableSession('yaohuo');
      const assertPickerOwner = () => {
        if (
          controller.signal.aborted ||
          !focusManager.isFocused() ||
          !isRouteFocused() ||
          replyDismissal.isClosing() ||
          getReplyComposerIntent() !== intent
        )
          throw new RequestCanceledError();
        assertWritableTicket(ticket);
      };
      assertPickerOwner();
      let selectionError = '';
      operation.phase = 'picking';
      await withPickedAttachmentCopies(
        {
          type: '*/*',
          signal: controller.signal,
          multiple: true,
          ...yaohuoFileBytePolicy,
          maxFiles,
          maxFilesMessage: '妖火文件回复最多选择 9 个附件'
        },
        async (result) => {
          operation.phase = 'preparing';
          if (result.canceled) return;
          if (result.assets.length > maxFiles) throw new Error('妖火文件回复最多选择 9 个附件');
          for (const asset of result.assets) {
            assertPickerOwner();
            try {
              copies.push(await stageReplyAttachmentFile(asset));
            } catch (error) {
              selectionError ||= errorMessage(error);
            }
          }
        }
      );
      assertPickerOwner();
      if (copies.length) {
        const next = [...stagedFiles.current, ...copies];
        accepted = topicComposer.changeFiles(next);
        if (accepted) stagedFiles.current = next;
      }
      if (selectionError) notify(selectionError);
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof RequestCanceledError)) notify(errorMessage(error));
    } finally {
      if (!accepted && copies.length) removeReplyAttachmentFiles(copies);
      if (replyUpload.current === operation) {
        replyUpload.current = null;
        setReplyFilePickerPending(false);
      }
    }
  }, [
    active,
    actionBusy,
    actionTopic?.source,
    replyFiles,
    notify,
    ensureWritableSession,
    isRouteFocused,
    getReplyComposerIntent,
    assertWritableTicket,
    topicComposer,
    replyDismissal
  ]);
  const uploadReplyMediaMarkup = useCallback(
    async (kind: 'image' | 'video') => {
      const trace = beginDiagnosticTrace('reply', 'image-upload', actionTopic ? { source: actionTopic.source } : {});
      const intent = getReplyComposerIntent();
      if (intent.kind === 'closed' || replyDismissal.isClosing()) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      const editTarget = intent.kind === 'edit' ? intent.target : null;
      if (!actionTopic || (!editTarget && !canSubmitReplyToTopic(actionTopic))) {
        finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
        return;
      }
      if (
        !sourceSupportsTopicAction(actionTopic.source, 'upload') ||
        (kind === 'video' && actionTopic.source !== 'yaohuo')
      ) {
        notify('当前来源暂不支持所选媒体上传');
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'unsupported' });
        return;
      }
      if (replyUpload.current) {
        finishDiagnosticTrace(trace, 'blocked', { source: actionTopic.source, reason: 'busy' });
        return;
      }
      const controller = new AbortController();
      const operation: ReplyMediaUpload = { controller, phase: 'preparing' };
      replyUpload.current = operation;
      const signal = controller.signal;
      const isCurrent = () =>
        !signal.aborted && !replyDismissal.isClosing() && getReplyComposerIntent() === intent && isRouteFocused();
      const reportProgress = (progress: UploadProgressEvent) => {
        if (replyUpload.current === operation && !signal.aborted) setReplyUploadProgress(progress);
      };
      const actionTopicKey = topicKey(actionTopic);
      let uploaded: { ticket: WritableSessionTicket; markup: string } | undefined;
      try {
        const result = await executeMutation(actionTopic, {
          intent: 'write',
          actionKey: `${topicReplyActionKey(actionTopicKey)}:${kind}`,
          busy: true,
          decision: {
            action: 'upload',
            reply: editTarget ? topicReplies.find((reply) => reply.commentId === editTarget.commentId) : undefined,
            objectAllowed: Boolean(editTarget) || canSubmitReplyToTopic(actionTopic)
          },
          ...(editTarget ? { editTarget } : {}),
          trace,
          isCurrent,
          task: async (ticket) => {
            const receipt = createUploadReceiptAttempt(
              forumWrites(queryClient, ticket),
              topicReplyTargetKey(actionTopic, editTarget)
            );
            const bed = receipt.needsReview
              ? await confirmUploadRetry(actionTopic.source === 'yaohuo' && kind === 'image', signal)
              : 'auto';
            if (!bed) throw new HandledMutationError('已取消上传', 'canceled', 'canceled');
            if (signal.aborted) throw new RequestCanceledError();
            const editRepliesKey = editTarget ? cacheKeys(actionTopic, ticket).repliesKey : null;
            const assertCurrentEditTarget = (serverConfirmed = false) => {
              if (editTarget && editRepliesKey)
                assertCurrentReplyEdit(
                  editTarget,
                  ticket,
                  actionTopic.source,
                  actionTopic.id,
                  editRepliesKey,
                  serverConfirmed
                );
            };
            assertWritableTicket(ticket);
            let nodeSeekApiKey: string | null = null;
            let nodeImageGeneration: number | undefined;
            if (actionTopic.source === 'nodeseek') {
              nodeSeekApiKey = await ensureNodeImageApiKey();
              if (!isCurrent()) throw new RequestCanceledError();
              assertWritableTicket(ticket);
              assertCurrentEditTarget();
              nodeImageGeneration = currentNodeImageApiKeyGeneration();
              if (!nodeSeekApiKey) {
                notify(NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE);
                throw new HandledMutationError(NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE, 'blocked', 'missing_credential');
              }
            }
            if (!isCurrent() || !focusManager.isFocused()) throw new RequestCanceledError();
            operation.phase = 'picking';
            return withPickedAttachmentCopies(
              {
                type: kind === 'video' ? 'video/*' : 'image/*',
                signal,
                maxFiles: 1,
                maxBytes: kind === 'video' ? MAX_YAOHUO_VIDEO_UPLOAD_BYTES : MAX_REPLY_IMAGE_UPLOAD_BYTES
              },
              async (picked) => {
                operation.phase = 'uploading';
                if (!isCurrent()) throw new RequestCanceledError();
                assertWritableTicket(ticket);
                if (!editTarget) assertReplyNotEnded();
                assertCurrentEditTarget();
                if (picked.canceled || !picked.assets?.[0]) {
                  throw new HandledMutationError('已取消选择', 'canceled', 'canceled');
                }
                const file =
                  kind === 'video'
                    ? normalizeYaohuoVideoAsset(picked.assets[0])
                    : normalizeReplyImageAsset(picked.assets[0]);
                const assertUploadOwner = () => {
                  if (!isCurrent() || !focusManager.isFocused()) throw new RequestCanceledError();
                  assertWritableTicket(ticket);
                  assertCurrentEditTarget();
                  if (!editTarget) assertReplyNotEnded();
                };
                return receipt
                  .transfer(
                    signal,
                    () => currentWritableTicket(ticket),
                    async (dispatchState, received) => {
                      let imageUrl = '';
                      if (kind === 'video' && !(await confirmVideoCompatibility(file.name, signal)))
                        throw new HandledMutationError('已取消上传', 'canceled', 'canceled');
                      assertUploadOwner();
                      if (isDiscourseSource(actionTopic.source)) {
                        imageUrl = await uploadLinuxDoReplyImage(
                          file,
                          {
                            fetcher: withRequestBeforeSend(
                              withDiagnosticFetcher(trace, reject401Fetcher),
                              assertUploadOwner
                            ),
                            userAgent: linuxDoUserAgent(),
                            expectedIdentityKey: ticket.identityKey,
                            sessionEpoch: ticket.sessionEpoch,
                            signal,
                            onProgress: reportProgress,
                            assertCurrent: assertUploadOwner
                          },
                          {
                            kind: 'topic',
                            privateMessage: editTarget?.isPrivateMessage ?? actionTopic.isPrivateMessage,
                            runAction: (action) =>
                              runLinuxDoRequest(action, trace, ticket, {
                                replyTopic: actionTopic,
                                ...(editTarget ? { editedReply: editTarget } : {}),
                                beforeSend: assertUploadOwner,
                                signal,
                                dispatchState,
                                onUploadProgress: reportProgress
                              })
                          }
                        );
                      } else if (actionTopic.source === 'yaohuo') {
                        imageUrl = await uploadHostedForumMedia(
                          file,
                          { source: 'yaohuo', kind, bed },
                          {
                            fetcher: (input, init) =>
                              withRequestBeforeSend(
                                withDiagnosticFetcher(trace, fetcher),
                                assertUploadOwner,
                                init?.method === 'POST' ? dispatchState : undefined
                              )(input, init),
                            signal,
                            onProgress: reportProgress
                          }
                        );
                      } else if (actionTopic.source === 'nodeseek' && nodeSeekApiKey) {
                        imageUrl = await uploadHostedForumMedia(
                          file,
                          { source: 'nodeseek', apiKey: nodeSeekApiKey },
                          {
                            fetcher: withRequestBeforeSend(
                              withDiagnosticFetcher(trace, reject401Fetcher),
                              () => {
                                assertUploadOwner();
                                if (nodeImageGeneration !== currentNodeImageApiKeyGeneration()) {
                                  throw new HandledMutationError('NodeImage 凭据已变化', 'stale', 'stale');
                                }
                              },
                              dispatchState
                            ),
                            signal,
                            onProgress: reportProgress
                          }
                        );
                        if (nodeImageGeneration !== currentNodeImageApiKeyGeneration()) {
                          if (imageUrl) received();
                          throw new HandledMutationError('NodeImage 凭据已变化', 'stale', 'stale', true);
                        }
                      }
                      if (!isCurrent()) throw new RequestCanceledError();
                      if (imageUrl) received();
                      assertWritableTicket(ticket, Boolean(imageUrl));
                      assertCurrentEditTarget(Boolean(imageUrl));
                      if (!imageUrl)
                        throw Object.assign(new Error('图片上传结果不正确'), { reason: 'invalid_response' });
                      return {
                        receipt: 'confirmed' as const,
                        applyResult: () => {
                          const markup =
                            kind === 'video'
                              ? `[movie]${imageUrl}[/movie]`
                              : replyImageMarkupForSource(actionTopic.source, imageUrl, file.name);
                          uploaded = { ticket, markup };
                          receipt.confirm();
                        }
                      };
                    }
                  )
                  .catch((error: unknown) => {
                    const outcome = receipt.failureReceipt(error);
                    if (signal.aborted) throw new TopicWriteFailure(outcome, new RequestCanceledError());
                    if (isNodeImageApiKeyExpiredError(error)) {
                      const message = errorMessage(error);
                      notify(message);
                      throw new TopicWriteFailure(
                        outcome,
                        new HandledMutationError(message, 'blocked', 'missing_credential')
                      );
                    }
                    throw new TopicWriteFailure(outcome, error);
                  });
              }
            );
          }
        });
        // The Android picker can end a foreground visit while the same composer still owns the upload.
        if (
          result.receipt !== 'confirmed' ||
          result.sync !== 'applied' ||
          !uploaded ||
          !currentWritableTicket(uploaded.ticket) ||
          !isCurrent()
        )
          return;
        return uploaded.markup;
      } finally {
        if (!isCurrent()) controller.abort();
        if (replyUpload.current === operation) {
          replyUpload.current = null;
          setReplyUploadProgress(undefined);
        }
      }
    },
    [
      assertReplyNotEnded,
      assertWritableTicket,
      cacheKeys,
      assertCurrentReplyEdit,
      ensureNodeImageApiKey,
      executeMutation,
      reject401Fetcher,
      fetcher,
      linuxDoUserAgent,
      currentWritableTicket,
      isRouteFocused,
      notify,
      queryClient,
      getReplyComposerIntent,
      replyDismissal,
      runLinuxDoRequest,
      actionTopic,
      topicReplies
    ]
  );
  const uploadReplyImageMarkup = useCallback(() => uploadReplyMediaMarkup('image'), [uploadReplyMediaMarkup]);
  const uploadReplyVideoMarkup = useCallback(() => uploadReplyMediaMarkup('video'), [uploadReplyMediaMarkup]);
  return {
    ...(replyFilePickerPending ? { replyFilePickerPending: true } : {}),
    replyUploadProgress,
    cancelReplyUpload,
    replyUploadUncertain,
    pickReplyFiles,
    onReplyMediaInserted: (kind: 'image' | 'video') => notify(kind === 'image' ? '图片已插入' : '视频已插入'),
    uploadReplyImageMarkup,
    uploadReplyVideoMarkup
  };
}
