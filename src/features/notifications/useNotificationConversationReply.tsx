import { replaceComposerSelection } from '@/ui/composer/plainTextSelection';
import { useNotificationReplyOperation } from './useNotificationReplyOperation';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { Alert } from 'react-native';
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
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { errorMessage } from '@/platform/network/errors';
import { isDefinitiveHttpRejection, RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';
import {
  forumQueryKeys,
  forumWriteReceiptKeys,
  createUploadReceiptAttempt,
  useUploadReceiptLock,
  linuxDoPollCapabilitiesQuery,
  linuxDoPrivateConversationTarget
} from '@/platform/query/serverState';
import { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { UNKNOWN_UPLOAD_MESSAGE, uploadOutcomeIsUnknown } from '@/platform/network/uploadOutcome';
import { confirmUploadRetry } from '@/ui/composer/UploadFeedback';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { retryEmojiCatalog } from '@/sources/emojiCatalog';
import { MAX_REPLY_IMAGE_UPLOAD_BYTES, normalizeReplyImageAsset } from '@/sources/imageUpload';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import { NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE } from '@/sources/nodeImageUploadAccess';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { ComposerCloseRequest } from '@/ui/sheets/useComposerDismissal';
import type { NotificationDetailScreen } from './NotificationDetailScreen';
import type { NotificationRouteRuntimeValue } from './NotificationRouteRuntime';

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
  runtime: NotificationRouteRuntimeValue;
  canAccessSource: boolean;
  routeFocused: boolean;
  appFocused: boolean;
  linuxDoPrivateTopic: boolean;
  detailQuery: Pick<UseQueryResult<NotificationDetail>, 'data' | 'refetch'>;
  detailQueryKey: ReturnType<typeof forumQueryKeys.notificationDetail>;
  showDetailVerification: (error: unknown) => void;
};

export function useNotificationConversationReply({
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
  const identityKey = route.params.identityKey;
  const currentIdentityKey = runtime.identityKeys[item.source];
  const replySessionEpoch = runtime.sessionEpochs[item.source];
  const gateway = runtime.gateway;
  const refreshSnapshots = runtime.refreshSnapshots;

  const composerControllersRef = useRef(new Set<AbortController>());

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
  const replyScopeRef = useCommittedRef({ canAccessSource, identityKey, itemId: item.id, replySessionEpoch });
  const {
    busy: replyBusy,
    uploading: replyUploading,
    uploadProgress: replyUploadProgress,
    hasOperation: hasReplyOperation,
    owns: ownsReply,
    beginSend: beginReplySend,
    beginUpload: beginReplyUpload,
    reportUploadProgress: reportReplyUploadProgress,
    confirmed: confirmReply,
    finish: finishReply,
    beginConfirmation: beginReplyConfirmation,
    cancelChangedDraft,
    consumeConfirmation: consumeReplyConfirmation,
    cancelConfirmation: cancelReplyConfirmation,
    cancel: cancelReply
  } = useNotificationReplyOperation(() => replyScopeRef.current);
  const changeReplyContent = useCallback(
    (content: string) => {
      cancelChangedDraft(content);
      replyDraftRevisionRef.current += 1;
      replyContentRef.current = content;
      setReplyContent(content);
    },
    [cancelChangedDraft]
  );

  useEffect(
    () => cancelReplyConfirmation,
    [cancelReplyConfirmation, routeFocused, canAccessSource, identityKey, item.id, replySessionEpoch]
  );
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (focused) return;
        cancelReplyConfirmation();
        cancelReply('sending');
      }),
    [cancelReply, cancelReplyConfirmation]
  );
  const replyTargetKey = notificationReplyTarget(item, detailQuery.data?.notification.actor.id ?? item.actor.id);
  const uploadReceiptKey = useMemo(
    () =>
      replyTargetKey
        ? forumWriteReceiptKeys.uploadUncertain(item.source, {
            identityKey,
            sessionEpoch: replySessionEpoch,
            targetKey: replyTargetKey
          })
        : null,
    [identityKey, item.source, replyTargetKey, replySessionEpoch]
  );
  const replyUploadUncertain = useUploadReceiptLock(uploadReceiptKey);
  const discourseEmojiSource =
    appFocused &&
    routeFocused &&
    canAccessSource &&
    detailQuery.data?.reply?.format === 'markdown' &&
    isDiscourseSource(item.source)
      ? item.source
      : null;
  const discourseEmojiQuery = useQuery({
    queryKey: forumQueryKeys.emojiUrls(discourseEmojiSource),
    gcTime: Infinity,
    enabled: Boolean(discourseEmojiSource),
    queryFn: ({ signal }) =>
      discourseEmojiSource
        ? retryEmojiCatalog(
            () => runtime.composer.getDiscourseEmojiUrls({ source: discourseEmojiSource, signal }),
            signal
          )
        : Promise.resolve({} as DiscourseEmojiUrlMap)
  });
  const discourseEmojiUrls = discourseEmojiSource ? discourseEmojiQuery.data || {} : {};
  const cancelComposerRequests = useCallback(() => {
    cancelReply();
    composerControllersRef.current.forEach((controller) => controller.abort());
    composerControllersRef.current.clear();
  }, [cancelReply]);
  useEffect(
    () => () => {
      cancelComposerRequests();
      setPendingUploadedImage(null);
    },
    [cancelComposerRequests, identityKey, item.id]
  );
  useEffect(() => {
    if (!routeFocused) cancelComposerRequests();
  }, [cancelComposerRequests, routeFocused]);
  useEffect(() => {
    if (canAccessSource) return;
    cancelComposerRequests();
    if (currentIdentityKey !== identityKey && !linuxDoPrivateTopic) {
      replyContentRef.current = '';
      setReplyContent('');
      setReplyPendingNodeSeekPolls([]);
    }
    setPendingUploadedImage(null);
    setReplyError('');
    setReplyStatus('');
    setOpenReplyFormat(null);
  }, [cancelComposerRequests, canAccessSource, currentIdentityKey, identityKey, linuxDoPrivateTopic]);
  const runComposerRequest = useCallback(
    async <T,>(operation: (signal: AbortSignal) => Promise<T>) => {
      const controller = new AbortController();
      composerControllersRef.current.add(controller);
      try {
        return await operation(controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) showDetailVerification(error);
        throw error;
      } finally {
        composerControllersRef.current.delete(controller);
      }
    },
    [showDetailVerification]
  );
  const resolveLinuxDoUpload = useCallback(
    (shortUrl: string) => runComposerRequest((signal) => gateway.resolveLinuxDoUpload(shortUrl, identityKey, signal)),
    [gateway, identityKey, runComposerRequest]
  );
  const loadLinuxDoPollCapabilities = useCallback(
    () =>
      runComposerRequest((signal) =>
        queryClient.fetchQuery(
          linuxDoPollCapabilitiesQuery(identityKey, replySessionEpoch, () =>
            gateway.loadLinuxDoPollCapabilities(identityKey, signal)
          )
        )
      ),
    [gateway, identityKey, queryClient, replySessionEpoch, runComposerRequest]
  );
  const loadLinuxDoTemplates = useCallback(
    () => runComposerRequest((signal) => gateway.loadLinuxDoTemplates(identityKey, signal)),
    [gateway, identityKey, runComposerRequest]
  );
  const useLinuxDoTemplate = useCallback(
    (id: string) => runComposerRequest((signal) => gateway.recordLinuxDoTemplateUse(id, identityKey, signal)),
    [gateway, identityKey, runComposerRequest]
  );
  const runAfterReplyClose = useLatestCallback((action?: NavigationAction) => {
    if (!routeFocused || !focusManager.isFocused() || !canAccessSource) return;
    if (action) navigation.dispatch(action);
    else void detailQuery.refetch();
  });
  const submitReply = useCallback(
    (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => {
      const submittedSnapshot = snapshot && Array.isArray(snapshot.validationIssues) ? snapshot : undefined;
      const submittedContent = submittedSnapshot?.markdown ?? replyContent;
      const submittedDraftRevision = replyDraftRevisionRef.current;
      if (
        !routeFocused ||
        !focusManager.isFocused() ||
        !canAccessSource ||
        hasReplyOperation() ||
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
      const submission = prepareForumReplySubmission(
        queryClient,
        item.source,
        { identityKey, sessionEpoch: replySessionEpoch, targetKey: replyTargetKey },
        submittedContent.trim()
      );
      if (submission.phase === 'sending') return;
      const send = () => {
        const run = beginReplySend({ identityKey, itemId: item.id, replySessionEpoch }, submission);
        if (!run) return Promise.resolve();
        const { controller, dispatchState, settle } = run;
        setReplyError('');
        setReplyStatus('');
        return gateway
          .replyToConversation(
            item,
            submittedContent,
            identityKey,
            controller.signal,
            dispatchState,
            ...((linuxDoPrivateTopic ? [replySessionEpoch] : []) as [number?])
          )
          .then(async (result) => {
            settle(result.confirmed ? 'confirmed' : 'uncertain');
            if (!ownsReply(controller)) return;
            if (!result.confirmed) {
              setReplyError(result.message || '原站未确认发送成功，请刷新会话后确认。');
              return;
            }
            confirmReply(controller);
            const isCurrent = () =>
              !controller.signal.aborted &&
              ownsReply(controller) &&
              replyScopeRef.current.canAccessSource &&
              replyScopeRef.current.identityKey === identityKey &&
              replyScopeRef.current.itemId === item.id &&
              replyScopeRef.current.replySessionEpoch === replySessionEpoch;
            const complete = () => {
              if (!isCurrent() || (!settleSubmission && replyDraftRevisionRef.current !== submittedDraftRevision))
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
            if (!isCurrent()) return;
            if (settleSubmission) await settleSubmission(complete);
            else complete();
            if (!isCurrent()) return;
            runtime.notify('回复已发送');
            await Promise.allSettled([
              queryClient.invalidateQueries({ queryKey: detailQueryKey }),
              queryClient.invalidateQueries({ queryKey: [...forumQueryKeys.notifications(item.source), 'list'] }),
              queryClient.invalidateQueries({ queryKey: [...forumQueryKeys.notifications('all'), 'list'] }),
              refreshSnapshots({ source: item.source, identityKey, sessionEpoch: replySessionEpoch })
            ]);
          })
          .catch((error) => {
            const rejected =
              isRecord(error) &&
              (error.serverRejected === true ||
                error.reason === 'http-401' ||
                (error.serverRejected !== false && isDefinitiveHttpRejection(error.status)));
            settle(dispatchState.mayHaveSent && !rejected ? 'uncertain' : 'failed');
            if (!ownsReply(controller)) return;
            if (linuxDoPrivateTopic && isRecord(error) && error.reason === 'private-topic-now-public')
              void detailQuery.refetch();
            setReplyError(
              dispatchState.mayHaveSent && !rejected
                ? `发送结果未确认，可能已发送，请先核对会话。${errorMessage(error)}`
                : errorMessage(error)
            );
            showDetailVerification(error);
          })
          .finally(() => {
            finishReply(controller);
          });
      };
      if (submission.phase !== 'uncertain') {
        return send();
      }
      const confirmation = beginReplyConfirmation(submittedContent);
      if (!confirmation) return;
      const confirmCurrent = () => consumeReplyConfirmation(confirmation);
      const dismissConfirmation = () => {
        if (confirmCurrent()) confirmation.complete();
      };
      Alert.alert(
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
              confirmation.complete();
            }
          },
          {
            text: '仍要重发',
            onPress: () => {
              if (confirmCurrent()) void send().then(confirmation.complete, confirmation.fail);
            }
          }
        ],
        { onDismiss: dismissConfirmation }
      );
      return confirmation.completed;
    },
    [
      canAccessSource,
      detailQueryKey,
      gateway,
      identityKey,
      item,
      linuxDoPrivateTopic,
      queryClient,
      refreshSnapshots,
      replyContent,
      replyScopeRef,
      replySessionEpoch,
      replyTargetKey,
      routeFocused,
      detailQuery,
      runtime,
      hasReplyOperation,
      ownsReply,
      beginReplySend,
      confirmReply,
      finishReply,
      showDetailVerification,
      beginReplyConfirmation,
      consumeReplyConfirmation,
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
      if (!pendingUploadedImage) return undefined;
      return applyYaohuoUploadedImage(pendingUploadedImage, selection);
    },
    [applyYaohuoUploadedImage, pendingUploadedImage]
  );
  const dismissPendingUploadedImage = useCallback(() => {
    setPendingUploadedImage(null);
    setReplyError('');
    setReplyStatus('');
  }, []);
  const uploadReplyImage = useCallback(
    async (selection?: { start: number; end: number }) => {
      const ownsFocus = () => routeFocused && (navigation.isFocused?.() ?? true) && focusManager.isFocused();
      const replyFormat = detailQuery.data?.reply?.format;
      const supportsImageUpload =
        replyFormat === 'markdown' || (item.source === 'yaohuo' && replyFormat === 'plain-text');
      if (
        !ownsFocus() ||
        !canAccessSource ||
        hasReplyOperation() ||
        Boolean(pendingUploadedImage) ||
        !supportsImageUpload ||
        detailQuery.data?.reply?.disabledReason
      ) {
        return undefined;
      }
      if (!uploadReceiptKey) {
        setReplyError('无法核对当前私信会话，请刷新后重试。');
        return undefined;
      }
      const startedRevision = replyDraftRevisionRef.current;
      const run = beginReplyUpload({ identityKey, itemId: item.id, replySessionEpoch });
      if (!run) return undefined;
      const { controller, dispatchState } = run;
      const receipt = createUploadReceiptAttempt(queryClient, uploadReceiptKey);
      const markUncertain = (error: unknown) => {
        const scope = replyScopeRef.current;
        if (
          scope.identityKey === identityKey &&
          scope.replySessionEpoch === replySessionEpoch &&
          uploadOutcomeIsUnknown(dispatchState, error)
        )
          receipt.markUncertain();
      };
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
            controller.signal.aborted ||
            ticket.identityKey !== identityKey ||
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
            controller.signal.addEventListener('abort', markUncertain, { once: true });
            try {
              const result = await gateway.uploadReplyImage(item.source, {
                expectedIdentityKey: identityKey,
                ...(item.source === 'linuxdo' && item.target.type === 'private-conversation'
                  ? { privateConversationId: item.target.conversationId, expectedSessionEpoch: ticket.sessionEpoch }
                  : {}),
                file,
                nodeImageApiKey,
                ...(item.source === 'yaohuo' ? { yaohuoBed: bed } : {}),
                beforeSend: assertCurrent,
                dispatchState,
                onProgress: (progress) => reportReplyUploadProgress(controller, progress),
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
              setReplyStatus('图片已插入草稿');
              return result.markup;
            } catch (error) {
              if (!controller.signal.aborted) markUncertain(error);
              throw error;
            } finally {
              controller.signal.removeEventListener('abort', markUncertain);
              stopSending();
            }
          }
        );
      } catch (error) {
        if (
          controller.signal.aborted ||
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
        finishReply(controller);
      }
    },
    [
      applyYaohuoUploadedImage,
      canAccessSource,
      detailQuery,
      gateway,
      identityKey,
      item.source,
      item.target,
      linuxDoPrivateTopic,
      runtime.composer,
      hasReplyOperation,
      beginReplyUpload,
      finishReply,
      queryClient,
      replyScopeRef,
      reportReplyUploadProgress,
      pendingUploadedImage,
      uploadReceiptKey,
      navigation,
      routeFocused,
      showDetailVerification,
      item.id,
      replySessionEpoch
    ]
  );
  const replyProps = {
    replyBusy,
    replyUploading,
    replyUploadProgress,
    onCancelReplyUpload: () => cancelReply('uploading'),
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
      setReplyError('');
      setReplyStatus('');
      setOpenReplyFormat(detailQuery.data?.reply?.format ?? null);
    },
    onReplyClose: () => {
      setReplyStatus('');
      setOpenReplyFormat(null);
    },
    onBackAfterReplyClose: () => {
      if (navigation.isFocused()) navigation.goBack();
    },
    onReplyContentChange: changeReplyContent,
    onReplySnapshot: (snapshot) => {
      setReplyPendingNodeSeekPolls(snapshot.pendingNodeSeekPolls);
    },
    onSubmitReply: submitReply,
    onLoadLinuxDoPollCapabilities: item.source === 'linuxdo' ? loadLinuxDoPollCapabilities : undefined,
    onResolveLinuxDoUpload: item.source === 'linuxdo' ? resolveLinuxDoUpload : undefined,
    onLoadLinuxDoTemplates: item.source === 'linuxdo' ? loadLinuxDoTemplates : undefined,
    onUseLinuxDoTemplate: item.source === 'linuxdo' ? useLinuxDoTemplate : undefined,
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
