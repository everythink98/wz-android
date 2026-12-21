import { replaceComposerSelection } from '@/ui/composer/plainTextSelection';
import { useNotificationReplyOperation } from './useNotificationReplyOperation';
import { useCallback, useContext, useEffect, useRef, useState, type ComponentProps } from 'react';
import { AppDialog } from '@/ui/controls/appDialog';
import { withPickedAttachmentCopies } from '@/platform/media/pickedAttachmentCopies';
import { NavigationRouteContext, usePreventRemove, type NavigationAction } from '@react-navigation/native';
import { focusManager, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { isRecord } from '@/domain/forum/html';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import type { ForumNotification, NotificationDetail } from '@/domain/notifications/models';
import type {
  ComposerSnapshot,
  ComposerSubmissionSettlement,
  PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { linuxDoComposerServices } from '@/ui/composer/linuxDoComposerServices';
import { useOwnerSignal, useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { errorMessage } from '@/platform/network/errors';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { forumQueryKeys, linuxDoPollCapabilitiesQuery } from '@/platform/query/serverState';
import {
  linuxDoPrivateConversationTarget,
  prepareForumReplySubmission,
  deliverForumReply
} from '@/platform/query/forumReplySubmission';
import { createUploadReceiptAttempt, useUploadReceiptLock } from '@/platform/query/forumReplyUpload';
import type { ForumWrites } from '@/platform/query/forumWrites';
import { UNKNOWN_UPLOAD_MESSAGE } from '@/platform/network/uploadOutcome';
import { confirmUploadRetry } from '@/ui/composer/UploadFeedback';
import { EMPTY_DISCOURSE_EMOJI_URLS } from '@/domain/forum/discourseReactions';
import { discourseEmojiQuery } from '@/sources/emojiCatalog';
import { MAX_REPLY_IMAGE_UPLOAD_BYTES, normalizeReplyImageAsset } from '@/sources/imageUpload';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import { NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE } from '@/sources/nodeImageUploadAccess';
import type { ComposerCloseRequest } from '@/ui/sheets/useComposerDismissal';
import type { NotificationDetailScreen } from './NotificationDetailScreen';
import { refreshAfterNotificationWrite, type NotificationInboxRuntime } from './NotificationRouteRuntime';

function MessageReplyRemovalGuard({ onRemove }: { onRemove: (action: NavigationAction) => void }) {
  usePreventRemove(true, ({ data }) => onRemove(data.action));
  return null;
}

function notificationReplyTarget(item: ForumNotification, memberId: string | undefined) {
  switch (item.target.type) {
    case 'private-conversation':
      return item.source === 'linuxdo'
        ? linuxDoPrivateConversationTarget(item.target.conversationId)
        : `pm:member:${item.target.conversationId}`;
    case 'chat-channel':
      return `chat:channel:${item.target.channelId}`;
    case 'message-detail':
      return memberId ? `pm:member:${memberId}` : undefined;
    default:
      return undefined;
  }
}

type ReplyOptions = NativeStackScreenProps<RootStackParamList, 'NotificationDetail'> & {
  runtime: NotificationInboxRuntime;
  writes: ForumWrites;
  canAccessSource: boolean;
  routeFocused: boolean;
  appFocused: boolean;
  linuxDoPrivateTopic: boolean;
  detailQuery: Pick<UseQueryResult<NotificationDetail>, 'data' | 'refetch'>;
  detailQueryKey: ReturnType<typeof forumQueryKeys.notificationDetail>;
  showDetailVerification: (error: unknown) => void;
};

export function useNotificationConversationReply({
  writes,
  navigation,
  route,
  runtime,
  canAccessSource,
  routeFocused,
  appFocused,
  linuxDoPrivateTopic,
  detailQuery,
  detailQueryKey,
  showDetailVerification
}: ReplyOptions) {
  const queryClient = useQueryClient();
  const item = route.params.notification;
  const { identityKey, sessionEpoch: replySessionEpoch } = writes.owner;
  const currentIdentityKey = runtime.identityKeys[item.source];
  const currentEpoch = useCommittedRef(replySessionEpoch);
  const replyTargetKey = notificationReplyTarget(item, detailQuery.data?.notification.actor.id ?? item.actor.id);
  const gateway = runtime.gateway;
  const refreshSnapshots = runtime.refreshSnapshots;

  const [replyContent, setReplyContent] = useState('');
  const replyContentRef = useRef('');
  const replyDraftRevisionRef = useRef(0);
  const [replyPendingNodeSeekPolls, setReplyPendingNodeSeekPolls] = useState<PendingNodeSeekPoll[]>([]);
  const [pendingUploadedImage, setPendingUploadedImage] = useState<string | null>(null);
  const [replyError, setReplyError] = useState('');
  const [replyStatus, setReplyStatus] = useState('');
  const [openReplyFormat, setOpenReplyFormat] = useState<NonNullable<NotificationDetail['reply']>['format'] | null>(
    null
  );
  const replyVisible = openReplyFormat !== null;
  const replyCloseRequest = useRef<ComposerCloseRequest>(null);
  const navigationRoute = useContext(NavigationRouteContext);
  const replyScope = canAccessSource
    ? JSON.stringify([item.source, item.id, identityKey, replySessionEpoch, replyTargetKey])
    : null;
  // A closing editor still owns its final snapshot after blur, until it closes or its session changes.
  const editorVisit = useScopedVisit(replyVisible ? replyScope : null);
  const {
    reply,
    visit,
    busy: replyBusy,
    uploading: replyUploading,
    uploadProgress: replyUploadProgress
  } = useNotificationReplyOperation(routeFocused ? replyScope : null);
  const ownsEditor = useCallback(() => visit.isCurrent() && editorVisit.isCurrent(), [editorVisit, visit]);
  const changeReplyContent = useVisitCallback(editorVisit, (content: string) => {
    if (replyContentRef.current === content) return;
    reply.cancelChangedDraft(content);
    replyDraftRevisionRef.current += 1;
    replyContentRef.current = content;
    setReplyContent(content);
  });

  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (focused) return;
        reply.cancelConfirmation();
        reply.cancel('sending');
      }),
    [reply]
  );
  const replyUploadUncertain = useUploadReceiptLock(writes, replyTargetKey);
  const discourseEmojiSource =
    appFocused &&
    routeFocused &&
    canAccessSource &&
    detailQuery.data?.reply?.format === 'markdown' &&
    isDiscourseSource(item.source)
      ? item.source
      : null;
  const emojiQuery = useQuery(discourseEmojiQuery(discourseEmojiSource, runtime.composer.getDiscourseEmojiUrls));
  const discourseEmojiUrls = (discourseEmojiSource && emojiQuery.data) ?? EMPTY_DISCOURSE_EMOJI_URLS;
  useEffect(() => {
    if (canAccessSource) return;
    if (currentIdentityKey !== identityKey && !linuxDoPrivateTopic) {
      replyContentRef.current = '';
      setReplyContent('');
      setReplyPendingNodeSeekPolls([]);
    }
    setPendingUploadedImage(null);
    setReplyError('');
    setReplyStatus('');
    setOpenReplyFormat(null);
  }, [canAccessSource, currentIdentityKey, identityKey, linuxDoPrivateTopic]);
  const editorSignal = useOwnerSignal(replyVisible && routeFocused ? editorVisit : null);
  const editorServices =
    item.source === 'linuxdo'
      ? linuxDoComposerServices({
          queryClient,
          getSignal: editorSignal,
          isCurrent: ownsEditor,
          onError: showDetailVerification,
          pollQuery: () =>
            linuxDoPollCapabilitiesQuery(identityKey, replySessionEpoch, ({ signal }) =>
              gateway.loadLinuxDoPollCapabilities(identityKey, signal)
            ),
          resolveUpload: (url, signal) => gateway.resolveLinuxDoUpload(url, identityKey, signal),
          loadTemplates: (signal) => gateway.loadLinuxDoTemplates(identityKey, signal),
          useTemplate: (id, signal) =>
            gateway.recordLinuxDoTemplateUse(id, {
              expectedIdentityKey: identityKey,
              signal,
              expectedSessionEpoch: replySessionEpoch,
              dispatchState: { mayHaveSent: false }
            })
        })
      : undefined;
  // A confirmed draft may close after the same participant signs in again. Read the current session then.
  const conversationVisit = useScopedVisit(routeFocused && canAccessSource ? identityKey : null);
  const runAfterReplyClose = useVisitCallback(conversationVisit, (action?: NavigationAction) => {
    if (navigation.isFocused?.() === false || !focusManager.isFocused()) return;
    if (action) navigation.dispatch(action);
    else void detailQuery.refetch();
  });
  const submitReply = useCallback(
    (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => {
      const submittedSnapshot = snapshot && Array.isArray(snapshot.validationIssues) ? snapshot : undefined;
      const submittedContent = submittedSnapshot?.markdown ?? replyContentRef.current;
      const submittedDraftRevision = replyDraftRevisionRef.current;
      if (
        !ownsEditor() ||
        navigation.isFocused?.() === false ||
        !focusManager.isFocused() ||
        reply.hasOperation() ||
        !submittedContent.trim() ||
        submittedSnapshot?.validationIssues.length ||
        !detailQuery.data?.reply ||
        detailQuery.data.reply.disabledReason
      ) {
        return;
      }
      if (!replyTargetKey) {
        setReplyError('无法核对当前私信会话，请刷新后重试。');
        return;
      }
      const submission = prepareForumReplySubmission(writes, replyTargetKey, submittedContent);
      if (submission.phase === 'sending') return;
      const send = (approval?: 'retry-confirmed') => {
        if (!ownsEditor() || navigation.isFocused?.() === false || !focusManager.isFocused()) return Promise.resolve();
        const run = reply.beginSend(visit, submission, approval);
        if (!run) return Promise.resolve();
        const { controller, dispatchState } = run;
        setReplyError('');
        setReplyStatus('');
        return deliverForumReply(
          run,
          () =>
            gateway.replyToConversation(item, submittedContent, {
              expectedIdentityKey: identityKey,
              signal: controller.signal,
              dispatchState,
              expectedSessionEpoch: replySessionEpoch
            }),
          (error) => (isLinuxDoCloudflareError(error) ? 'verification-required' : undefined)
        )
          .then(async (decision) => {
            if (!reply.owns(controller)) return;
            if (!decision.accepted) {
              if ('error' in decision) {
                const { error, outcome } = decision;
                if (linuxDoPrivateTopic && isRecord(error) && error.reason === 'private-topic-now-public')
                  void detailQuery.refetch();
                setReplyError(
                  outcome === 'uncertain'
                    ? `发送结果未确认，可能已发送，请先核对会话。${errorMessage(error)}`
                    : errorMessage(error)
                );
                showDetailVerification(error);
                return;
              }
              setReplyError(decision.message);
              return;
            }
            reply.confirmed(controller);
            const complete = () => {
              if (
                !reply.owns(controller) ||
                (!settleSubmission && replyDraftRevisionRef.current !== submittedDraftRevision)
              )
                return false;
              replyDraftRevisionRef.current += 1;
              replyContentRef.current = '';
              setReplyContent('');
              setReplyPendingNodeSeekPolls([]);
              setPendingUploadedImage(null);
              setReplyStatus('');
              setOpenReplyFormat(null);
              return true;
            };
            if (!reply.owns(controller)) return;
            try {
              if (settleSubmission) await settleSubmission(complete);
              else complete();
              if (!reply.owns(controller)) return;
              if (decision.receipt.kind === 'enqueued') {
                runtime.notify(decision.receipt.message);
                return;
              }
              runtime.notify('回复已发送');
              await refreshAfterNotificationWrite(
                queryClient,
                refreshSnapshots,
                { source: item.source, identityKey, sessionEpoch: replySessionEpoch },
                detailQueryKey
              );
            } catch {
              if (reply.owns(controller))
                setReplyError(
                  decision.receipt.kind === 'enqueued'
                    ? '回复已提交审核，草稿暂未同步，请勿重复发送。'
                    : '回复已发送，暂未同步，请刷新会话核对，勿重复发送。'
                );
            }
          })
          .finally(() => {
            reply.finish(controller);
          });
      };
      if (submission.phase !== 'uncertain') {
        return send();
      }
      const confirmation = reply.beginConfirmation(visit, submittedContent);
      if (!confirmation) return;
      const confirmCurrent = () => reply.consumeConfirmation(confirmation);
      const dismissConfirmation = () => {
        if (confirmCurrent()) confirmation.resolve();
      };
      AppDialog.show(
        '私信可能已发送',
        '上次发送结果尚未确认，请先核对会话；仍要重发可能造成重复消息。',
        [
          {
            text: '取消',
            style: 'cancel',
            onPress: dismissConfirmation
          },
          {
            text: '核对会话',
            onPress: () => {
              if (!confirmCurrent()) return;
              if (replyCloseRequest.current) replyCloseRequest.current(runAfterReplyClose);
              else runAfterReplyClose();
              confirmation.resolve();
            }
          },
          {
            text: '仍要重发',
            style: 'destructive',
            onPress: () => {
              if (confirmCurrent()) void send('retry-confirmed').then(confirmation.resolve, confirmation.reject);
            }
          }
        ],
        { onDismiss: dismissConfirmation, signal: confirmation.controller.signal }
      );
      return confirmation.promise;
    },
    [
      visit,
      ownsEditor,
      detailQueryKey,
      gateway,
      identityKey,
      item,
      linuxDoPrivateTopic,
      queryClient,
      refreshSnapshots,
      reply,
      replySessionEpoch,
      replyTargetKey,
      writes,
      navigation,
      detailQuery,
      runtime,
      showDetailVerification,
      runAfterReplyClose
    ]
  );
  const applyYaohuoUploadedImage = useCallback(
    (markup: string, selection?: { start: number; end: number }) => {
      const { content: next, cursor } = replaceComposerSelection(replyContentRef.current, selection, markup);
      const maxLength = detailQuery.data?.reply?.maxLength;
      if (maxLength && next.replace(/\r\n?/g, '\n').length > maxLength) {
        setPendingUploadedImage(markup);
        setReplyError('');
        setReplyStatus(`图片已上传，正文超出 ${maxLength} 字暂未插入`);
        return undefined;
      }
      changeReplyContent(next);
      setPendingUploadedImage(null);
      setReplyError('');
      setReplyStatus('图片已插入草稿');
      return { cursor };
    },
    [changeReplyContent, detailQuery.data?.reply?.maxLength]
  );
  const insertPendingUploadedImage = useCallback(
    (selection?: { start: number; end: number }) => {
      if (!ownsEditor() || !pendingUploadedImage) return undefined;
      return applyYaohuoUploadedImage(pendingUploadedImage, selection);
    },
    [applyYaohuoUploadedImage, pendingUploadedImage, ownsEditor]
  );
  const dismissPendingUploadedImage = useVisitCallback(editorVisit, () => {
    setPendingUploadedImage(null);
    setReplyError('');
    setReplyStatus('');
  });
  const uploadReplyImage = useCallback(
    async (selection?: { start: number; end: number }) => {
      const ownsFocus = () => ownsEditor() && (navigation.isFocused?.() ?? true) && focusManager.isFocused();
      const replyFormat = detailQuery.data?.reply?.format;
      const supportsImageUpload =
        replyFormat === 'markdown' || (item.source === 'yaohuo' && replyFormat === 'plain-text');
      if (
        !ownsFocus() ||
        reply.hasOperation() ||
        Boolean(pendingUploadedImage) ||
        !supportsImageUpload ||
        detailQuery.data?.reply?.disabledReason
      ) {
        return undefined;
      }
      if (!replyTargetKey) {
        setReplyError('无法核对当前私信会话，请刷新后重试。');
        return undefined;
      }
      const startedRevision = replyDraftRevisionRef.current;
      const controller = reply.beginUpload(visit);
      if (!controller) return undefined;
      const receipt = createUploadReceiptAttempt(writes, replyTargetKey);
      const ownsReceipt = () => currentEpoch.current === replySessionEpoch;
      const stopRoute = navigation.addListener?.('blur', () => controller.abort());
      const stopPreparing = focusManager.subscribe((focused) => {
        if (!focused) controller.abort();
      });
      setReplyError('');
      setReplyStatus('');
      try {
        const bed = receipt.needsReview
          ? await confirmUploadRetry(item.source === 'yaohuo', controller.signal)
          : 'auto';
        if (!bed) return undefined;
        if (controller.signal.aborted || !ownsFocus()) return undefined;
        const ticket = await withAbortableTimeout(() => runtime.composer.ensureWritableSession(item.source), {
          signal: controller.signal
        });
        let nodeImageGeneration: number | undefined;
        const assertCurrent = () => {
          if (
            !reply.owns(controller) ||
            ticket.source !== item.source ||
            ticket.identityKey !== identityKey ||
            ticket.sessionEpoch !== replySessionEpoch ||
            !runtime.composer.isWritableSessionTicketCurrent(ticket)
          ) {
            const error = new Error('账号状态已变化');
            error.name = 'AbortError';
            throw error;
          }
          if (nodeImageGeneration !== undefined && nodeImageGeneration !== currentNodeImageApiKeyGeneration()) {
            throw Object.assign(new Error('NodeImage 凭据已变化'), { reason: 'stale' });
          }
        };
        assertCurrent();
        if (!ownsFocus()) return undefined;
        let nodeImageApiKey: string | undefined;
        if (item.source === 'nodeseek') {
          nodeImageApiKey =
            (await withAbortableTimeout(() => runtime.composer.ensureNodeImageApiKey(), {
              signal: controller.signal
            })) || undefined;
          assertCurrent();
          nodeImageGeneration = currentNodeImageApiKeyGeneration();
          if (!nodeImageApiKey) {
            throw new Error(NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE);
          }
        }
        if (!ownsFocus()) return undefined;
        stopPreparing();
        return await withPickedAttachmentCopies(
          { type: 'image/*', signal: controller.signal, maxFiles: 1, maxBytes: MAX_REPLY_IMAGE_UPLOAD_BYTES },
          async (picked) => {
            assertCurrent();
            if (!ownsFocus() || picked.canceled || !picked.assets?.[0]) return undefined;
            const file = normalizeReplyImageAsset(picked.assets[0]);
            const stopSending = focusManager.subscribe((focused) => {
              if (!focused) controller.abort();
            });
            return receipt
              .transfer(controller.signal, ownsReceipt, async (dispatchState) => {
                const result = await gateway.uploadReplyImage(item.source, {
                  expectedIdentityKey: identityKey,
                  expectedSessionEpoch: replySessionEpoch,
                  ...(item.source === 'linuxdo' && item.target.type === 'private-conversation'
                    ? { privateConversationId: item.target.conversationId }
                    : {}),
                  file,
                  nodeImageApiKey,
                  ...(item.source === 'yaohuo' ? { yaohuoBed: bed } : {}),
                  beforeSend: assertCurrent,
                  dispatchState,
                  onProgress: (progress) => reply.reportUploadProgress(controller, progress),
                  signal: controller.signal
                });
                assertCurrent();
                receipt.confirm();
                if (item.source === 'yaohuo') {
                  if (replyDraftRevisionRef.current !== startedRevision) {
                    setPendingUploadedImage(result.markup);
                    setReplyStatus('图片已上传，正文已变化暂未插入');
                    return undefined;
                  }
                  return applyYaohuoUploadedImage(result.markup, selection);
                }
                return result.markup;
              })
              .finally(stopSending);
          }
        );
      } catch (error) {
        if (
          !reply.owns(controller) ||
          error instanceof RequestCanceledError ||
          (error instanceof Error && error.name === 'AbortError')
        )
          return undefined;
        if (linuxDoPrivateTopic && isRecord(error) && error.reason === 'private-topic-now-public')
          void detailQuery.refetch();
        showDetailVerification(error);
        setReplyError(errorMessage(error));
        return undefined;
      } finally {
        stopPreparing();
        stopRoute?.();
        reply.finish(controller);
      }
    },
    [
      applyYaohuoUploadedImage,
      currentEpoch,
      detailQuery,
      gateway,
      identityKey,
      item.source,
      item.target,
      linuxDoPrivateTopic,
      runtime.composer,
      reply,
      writes,
      pendingUploadedImage,
      replyTargetKey,
      ownsEditor,
      navigation,
      visit,
      showDetailVerification,
      replySessionEpoch
    ]
  );
  const replyProps = {
    replyBusy,
    replyUploading,
    replyUploadProgress,
    onCancelReplyUpload: () => {
      if (editorVisit.isCurrent()) reply.cancel('uploading');
    },
    replyCloseRequestRef: replyCloseRequest,
    pendingReplyTarget:
      canAccessSource && openReplyFormat
        ? { id: item.id, source: item.source, format: openReplyFormat, disabledReason: '请先核对会话后再发送。' }
        : undefined,
    replySessionEpoch,
    replyContent,
    replyPendingNodeSeekPolls,
    discourseEmojiUrls,
    replyError: [replyUploadUncertain && UNKNOWN_UPLOAD_MESSAGE, replyError].filter(Boolean).join('\n') || undefined,
    replyStatus,
    pendingReplyImageMarkup: pendingUploadedImage,
    replyVisible,
    onOpenReply: () => {
      if (!visit.isCurrent()) return;
      setReplyError('');
      setReplyStatus('');
      setOpenReplyFormat(detailQuery.data?.reply?.format ?? null);
    },
    onReplyClose: () => {
      if (!editorVisit.isCurrent()) return;
      reply.cancelConfirmation();
      setReplyStatus('');
      setOpenReplyFormat(null);
    },
    onBackAfterReplyClose: () => {
      if (visit.isCurrent() && navigation.isFocused()) navigation.goBack();
    },
    onReplyContentChange: changeReplyContent,
    onReplySnapshot: (snapshot) => {
      if (editorVisit.isCurrent()) setReplyPendingNodeSeekPolls(snapshot.pendingNodeSeekPolls);
    },
    onSubmitReply: submitReply,
    ...editorServices,
    onReplyImageInserted: () => {
      if (editorVisit.isCurrent()) setReplyStatus('图片已插入草稿');
    },
    onUploadReplyImage: uploadReplyImage,
    onInsertPendingReplyImage: item.source === 'yaohuo' ? insertPendingUploadedImage : undefined,
    onDismissPendingReplyImage: item.source === 'yaohuo' ? dismissPendingUploadedImage : undefined
  } satisfies Partial<ComponentProps<typeof NotificationDetailScreen>>;
  const removalGuard =
    navigationRoute?.key === route.key && replyVisible && canAccessSource ? (
      <MessageReplyRemovalGuard
        onRemove={(action) => {
          const close = replyCloseRequest.current;
          if (close) close(() => runAfterReplyClose(action));
          else runAfterReplyClose(action);
        }}
      />
    ) : null;
  return { replyProps, removalGuard };
}
