import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction
} from 'react';
import { Image } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { focusManager } from '@tanstack/react-query';
import {
  yaohuoFileBytePolicy,
  type TopicCreationContext,
  type TopicEditContext,
  type TopicCreationSource,
  type TopicDraft,
  type TopicDraftAttachment
} from '@/domain/forum/topicComposer';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { errorMessage } from '@/platform/network/errors';
import { withPickedAttachmentCopies } from '@/platform/media/pickedAttachmentCopies';
import {
  isConfirmedUploadRejection,
  UNKNOWN_UPLOAD_MESSAGE,
  uploadOutcomeIsUnknown
} from '@/platform/network/uploadOutcome';
import {
  RequestCanceledError,
  withRequestBeforeSend,
  type Fetcher,
  type RequestDispatchState,
  type UploadProgressEvent
} from '@/platform/network/request';
import {
  knownTopicDraftAttachmentSize,
  UNKNOWN_UPLOAD_FILE_MISSING,
  persistTopicDraftAttachment,
  removeTopicDraftAttachmentFile
} from '@/platform/media/topicDraftAttachments';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import {
  MAX_YAOHUO_VIDEO_UPLOAD_BYTES,
  normalizeYaohuoVideoAsset,
  prepareLinuxDoUploadImage
} from '@/sources/composerGateway';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { MAX_REPLY_IMAGE_UPLOAD_BYTES, normalizeReplyImageAsset } from '@/sources/imageUpload';
import { confirmUploadRetry, confirmVideoCompatibility } from '@/ui/composer/UploadFeedback';
import type { StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import type { TopicComposerRouteRuntimeValue } from './TopicComposerRouteRuntime';
import { uploadTopicAttachment, validateTopicAttachment } from './topicCreationActions';

const FILE_LIMIT_MESSAGE = '文件帖最多选择 9 个文件';

type AttachmentWork = {
  picker?: { abort: AbortController; phase: 'preparing' | 'selecting'; hostInsert: boolean };
  upload?: { abort: AbortController; phase: 'reviewing' | 'uploading'; promise: Promise<string | undefined> };
};

function needsUploadReview(files: TopicDraftAttachment[], attachments: TopicDraftAttachment[]) {
  const requested = new Set(files.map((file) => file.uri));
  for (const file of attachments) {
    if (!requested.size) break;
    // Match only the first draft entry for each URI, just like the upload loop.
    if (requested.delete(file.uri) && file.status === 'unknown') return true;
  }
  return false;
}

function attachmentPickerOptions(
  kind: TopicDraftAttachment['kind'],
  context: TopicCreationContext,
  attachments: TopicDraftAttachment[]
) {
  if (kind === 'yaohuo-file') {
    const remainingFiles = 9 - attachments.filter((file) => file.kind === kind).length;
    return {
      remainingFiles,
      options: {
        type: '*/*',
        multiple: true,
        ...yaohuoFileBytePolicy,
        maxFiles: Math.max(0, remainingFiles),
        maxFilesMessage: FILE_LIMIT_MESSAGE
      }
    };
  }
  if (kind === 'video')
    return { options: { type: 'video/*', multiple: false, maxBytes: MAX_YAOHUO_VIDEO_UPLOAD_BYTES, maxFiles: 1 } };
  const image = kind === 'image';
  const maxBytes =
    context.source !== 'linuxdo'
      ? MAX_REPLY_IMAGE_UPLOAD_BYTES
      : image
        ? Math.max(context.maxImageBytes, MAX_REPLY_IMAGE_UPLOAD_BYTES)
        : context.maxAttachmentBytes;
  return { options: { type: image ? 'image/*' : '*/*', multiple: true, maxBytes } };
}

export function useTopicAttachmentUploadController({
  active,
  owner: { source, identityKey, target, sessionEpoch, enabled },
  ownsFocus,
  mounted,
  draftRef,
  editorRef,
  ownsVisibleDraft,
  runtimeRef,
  context,
  editContext,
  isLocalOwner,
  assertOwner,
  operationIdle,
  installDraft,
  persist,
  flush,
  change,
  setError,
  requestAccess,
  captureLinuxDoVerification,
  confirmOnCurrentRoute
}: {
  active: boolean;
  owner: {
    source: TopicCreationSource | null;
    identityKey: string;
    target: string;
    sessionEpoch: number;
    enabled: boolean;
  };
  ownsFocus(): boolean;
  mounted: RefObject<boolean>;
  draftRef: RefObject<TopicDraft | null>;
  editorRef: RefObject<StructuredReplyComposerHandle | null>;
  ownsVisibleDraft(value: TopicDraft): boolean;
  runtimeRef: RefObject<TopicComposerRouteRuntimeValue>;
  context: TopicCreationContext | null;
  editContext: TopicEditContext | null;
  isLocalOwner(value: TopicDraft, ticket?: WritableSessionTicket): boolean;
  assertOwner(value: TopicDraft, ticket?: WritableSessionTicket): void;
  operationIdle(): boolean;
  installDraft(value: TopicDraft): void;
  persist(value: TopicDraft): Promise<void>;
  flush(): Promise<TopicDraft | null>;
  change(update: (value: TopicDraft) => TopicDraft): boolean | void;
  setError: Dispatch<SetStateAction<string>>;
  requestAccess(value: TopicDraft): Promise<{ ticket: WritableSessionTicket; fetcher: Fetcher; userAgent: string }>;
  captureLinuxDoVerification(): (value: TopicDraft, message: string, ticket?: WritableSessionTicket) => void;
  confirmOnCurrentRoute(
    title: string,
    message: string,
    label?: string,
    cancelLabel?: string,
    style?: 'default' | 'destructive'
  ): Promise<boolean>;
}) {
  const work = useRef<AttachmentWork>({});
  const pendingUpload = useCallback(() => work.current.upload?.promise, []);
  const hasAttachmentWork = useCallback(() => Boolean(work.current.picker || work.current.upload), []);
  const cancelInterruptedWork = useCallback((cause: 'owner-changed' | 'route-left' | 'background') => {
    const { upload, picker } = work.current;
    if (cause === 'owner-changed') {
      picker?.abort.abort();
      if (upload?.phase === 'reviewing') upload.abort.abort();
      return;
    }
    upload?.abort.abort();
    // The Android document picker owns the foreground while the user chooses a file.
    if (cause !== 'background' || picker?.phase !== 'selecting') picker?.abort.abort();
  }, []);
  useLayoutEffect(
    () => () => cancelInterruptedWork('owner-changed'),
    [source, identityKey, target, sessionEpoch, enabled, cancelInterruptedWork]
  );
  useEffect(() => {
    if (!active) cancelInterruptedWork('route-left');
  }, [active, cancelInterruptedWork]);
  useEffect(() => {
    const onFocus = (focused: boolean) => {
      if (!focused) cancelInterruptedWork('background');
    };
    onFocus(focusManager.isFocused());
    const unsubscribe = focusManager.subscribe(onFocus);
    return () => {
      unsubscribe();
      cancelInterruptedWork('route-left');
    };
  }, [cancelInterruptedWork]);
  const waitForUploads = useCallback(
    async (signal: AbortSignal | null) => {
      const { picker, upload: pending } = work.current;
      if (!pending) return !picker;
      if (pending.phase === 'reviewing') return false;
      if (!signal || !ownsFocus()) return false;
      const choice = await new Promise<'wait' | 'cancel' | 'stay'>((resolve) =>
        AppDialog.show(
          '上传尚未结束',
          '可以等待上传完成，或取消剩余上传后继续。已完成的上传和本地文件都会保留。',
          [
            { text: '留在此页', style: 'cancel', onPress: () => resolve('stay') },
            { text: '取消剩余上传', style: 'destructive', onPress: () => resolve('cancel') },
            { text: '等待上传完成', onPress: () => resolve('wait') }
          ],
          { signal }
        )
      );
      if (choice === 'stay' || !ownsFocus()) return false;
      if (choice === 'cancel' && work.current.upload === pending) pending.abort.abort();
      await pending.promise;
      return ownsFocus();
    },
    [ownsFocus]
  );
  const [attachmentPhase, setAttachmentPhase] = useState<
    'idle' | 'picking' | 'editor-picking' | 'reviewing' | 'uploading'
  >('idle');
  const updateAttachmentWork = useCallback(
    (next: AttachmentWork) => {
      work.current = next;
      if (!mounted.current) return;
      const pickerPhase = next.picker?.hostInsert ? 'editor-picking' : 'picking';
      setAttachmentPhase(next.upload?.phase ?? (next.picker ? pickerPhase : 'idle'));
    },
    [mounted]
  );
  const [attachmentProgress, setAttachmentProgress] = useState<{ uri: string; event: UploadProgressEvent } | null>(
    null
  );
  const uploadFiles = useCallback(
    (files: TopicDraftAttachment[], insert = true) => {
      if (work.current.upload || !operationIdle()) return Promise.resolve(undefined);
      const value = draftRef.current;
      if (!value || !context || context.source !== value.source) return Promise.resolve(undefined);
      if (value.edit && !editContext?.permissions.body) return Promise.resolve(undefined);
      const abort = new AbortController();
      const requiresReview = needsUploadReview(files, value.attachments);
      const showVerification = captureLinuxDoVerification();
      const promise = (async () => {
        const markups: string[] = [];
        let pendingVerification: { message: string; ticket: WritableSessionTicket } | undefined;
        const changeFile = (uri: string, patch: Partial<TopicDraftAttachment>) => {
          const current = draftRef.current;
          if (!current || current.id !== value.id || current.identityKey !== value.identityKey)
            throw new Error('上传所属草稿已变化，请先核对上传结果');
          const next = {
            ...current,
            revision: current.revision + 1,
            updatedAt: Date.now(),
            attachments: current.attachments.map((file) => (file.uri === uri ? { ...file, ...patch } : file))
          };
          installDraft(next);
          return next;
        };
        // Account restoration waits for this promise, including receipts that arrive after unmount.
        const updateFile = (uri: string, patch: Partial<TopicDraftAttachment>) => persist(changeFile(uri, patch));
        try {
          const bed = requiresReview
            ? await confirmUploadRetry(
                value.source === 'yaohuo' && files.every((file) => file.kind === 'image'),
                abort.signal
              )
            : 'auto';
          if (!bed || abort.signal.aborted || !isLocalOwner(value)) return;
          const currentWork = work.current;
          if (requiresReview && currentWork.upload)
            updateAttachmentWork({ ...currentWork, upload: { ...currentWork.upload, phase: 'uploading' } });
          setError('');
          const access = await requestAccess(value);
          if (abort.signal.aborted) return;
          const apiKey = value.source === 'nodeseek' ? await runtimeRef.current.ensureNodeImageApiKey() : null;
          if (abort.signal.aborted) return;
          const generation = currentNodeImageApiKeyGeneration();
          if (value.source === 'nodeseek' && !apiKey) throw new Error('请到账号中心获取 NodeImage 授权');
          for (const file of files) {
            if (abort.signal.aborted) break;
            assertOwner(value, access.ticket);
            const currentFile = draftRef.current?.attachments.find((item) => item.uri === file.uri);
            if (!currentFile || currentFile.status === 'uploaded') continue;
            if (knownTopicDraftAttachmentSize(currentFile.uri) !== currentFile.size) {
              const unknown = currentFile.status === 'unknown';
              const message = unknown ? UNKNOWN_UPLOAD_FILE_MISSING : '本机附件已丢失或变化，请重新选择文件';
              await updateFile(currentFile.uri, { status: unknown ? 'unknown' : 'failed', error: message });
              throw new Error(message);
            }
            try {
              await updateFile(file.uri, { status: 'uploading', error: undefined });
            } catch (error) {
              // No transfer has started. Restore only this file in the latest draft, preserving concurrent edits.
              changeFile(file.uri, { status: currentFile.status, error: currentFile.error });
              throw error;
            }
            const dispatchState: RequestDispatchState = { mayHaveSent: false };
            let confirmedMarkup: string | undefined;
            let placeholder: { editor: StructuredReplyComposerHandle; id: string } | undefined;
            try {
              if (insert) {
                const editor = editorRef.current;
                if (!editor) throw new Error('编辑器尚未就绪，请稍后上传');
                placeholder = { editor, id: await editor.beginImageUpload() };
                assertOwner(value, access.ticket);
              }
              const markup = await uploadTopicAttachment({
                source: value.source,
                file: currentFile,
                context,
                yaohuoBed: bed,
                signal: abort.signal,
                onProgress: (event) => {
                  if (!abort.signal.aborted && ownsVisibleDraft(value)) setAttachmentProgress({ uri: file.uri, event });
                },
                userAgent: access.userAgent,
                fetcher: async (input, init) => {
                  const mutation = !['GET', 'HEAD', 'OPTIONS'].includes((init?.method || 'GET').toUpperCase());
                  return withRequestBeforeSend(
                    access.fetcher,
                    () => {
                      assertOwner(value, access.ticket);
                      if (value.source === 'nodeseek' && generation !== currentNodeImageApiKeyGeneration())
                        throw new Error('NodeImage 凭据已变化');
                    },
                    mutation ? dispatchState : undefined
                  )(input, init);
                },
                nodeImageApiKey: apiKey
              });
              confirmedMarkup = markup;
              await updateFile(file.uri, { status: 'uploaded', markup, error: undefined });
              if (abort.signal.aborted) break;
              assertOwner(value, access.ticket);
              if (placeholder) {
                await placeholder.editor.finishImageUpload(placeholder.id, markup);
                placeholder = undefined;
              } else markups.push(markup);
              if (draftRef.current) await persist(draftRef.current);
            } catch (cause) {
              // Only an explicit request rejection confirms that an upload did not succeed.
              // Timeout/conflict responses, 5xx and a lost response still require reconciliation.
              const canceled = abort.signal.aborted || cause instanceof RequestCanceledError;
              const unknown =
                !confirmedMarkup && (currentFile.status === 'unknown' || uploadOutcomeIsUnknown(dispatchState, cause));
              const verificationRequired =
                !confirmedMarkup &&
                value.source === 'linuxdo' &&
                sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required';
              const detail = errorMessage(cause);
              let receiptError = detail;
              if (unknown) {
                receiptError =
                  (!canceled && !dispatchState.mayHaveSent) || isConfirmedUploadRejection(cause)
                    ? `${detail}\n上次${UNKNOWN_UPLOAD_MESSAGE}`
                    : UNKNOWN_UPLOAD_MESSAGE;
              }
              const message = verificationRequired && unknown ? `${detail}；${UNKNOWN_UPLOAD_MESSAGE}` : receiptError;
              if (!confirmedMarkup)
                await updateFile(file.uri, {
                  status: unknown ? 'unknown' : abort.signal.aborted ? 'queued' : 'failed',
                  error: abort.signal.aborted && !unknown ? undefined : receiptError
                });
              if ((!abort.signal.aborted || unknown) && ownsVisibleDraft(value))
                setError(confirmedMarkup ? '附件已上传，可从上传记录再次插入：' + detail : message);
              if (verificationRequired && !abort.signal.aborted)
                pendingVerification = { message, ticket: access.ticket };
              break;
            } finally {
              // Only the captured editor owns this token; a restored draft must never receive it.
              if (placeholder) await placeholder.editor.finishImageUpload(placeholder.id).catch(() => undefined);
            }
          }
        } catch (cause) {
          if (!abort.signal.aborted && !(cause instanceof RequestCanceledError) && ownsVisibleDraft(value))
            setError(errorMessage(cause));
        } finally {
          updateAttachmentWork({ picker: work.current.picker });
          if (mounted.current) setAttachmentProgress(null);
        }
        if (pendingVerification && !abort.signal.aborted)
          showVerification(value, pendingVerification.message, pendingVerification.ticket);
        return markups.length ? markups.join('\n') : undefined;
      })();
      updateAttachmentWork({
        ...work.current,
        upload: { abort, promise, phase: requiresReview ? 'reviewing' : 'uploading' }
      });
      return promise;
    },
    [
      mounted,
      draftRef,
      editorRef,
      setError,
      assertOwner,
      captureLinuxDoVerification,
      updateAttachmentWork,
      context,
      installDraft,
      isLocalOwner,
      persist,
      requestAccess,
      runtimeRef,
      ownsVisibleDraft,
      editContext,
      operationIdle
    ]
  );

  const isAttachmentUploadInProgress = useCallback(() => {
    const { upload, picker } = work.current;
    return Boolean(upload || (picker && !picker.hostInsert));
  }, []);
  const cancelAttachmentUpload = useCallback(() => {
    const { upload, picker } = work.current;
    (upload ?? picker)?.abort.abort();
  }, []);

  const pickAttachments = useCallback(
    async (kind: TopicDraftAttachment['kind'], hostInsert = false, onPickerOpening?: () => void) => {
      const owner = draftRef.current;
      if (!owner || !context || hasAttachmentWork() || !operationIdle()) return;
      const picker = new AbortController();
      const job: NonNullable<AttachmentWork['picker']> = { abort: picker, phase: 'preparing', hostInsert };
      updateAttachmentWork({ ...work.current, picker: job });
      setError('');
      const rejected: string[] = [];
      try {
        const value = await flush();
        if (!value || value.id !== owner.id || picker.signal.aborted || !isLocalOwner(owner)) return;
        if (value.edit && !editContext?.permissions.body) throw new Error('原站不允许编辑正文');
        if (kind !== 'yaohuo-file' && value.attachments.some((file) => file.status === 'unknown'))
          throw new Error('请先在上传记录中核对上次上传结果');
        if (kind === 'video' && value.source !== 'yaohuo') throw new Error('当前站点不支持上传视频');
        const ticket = await runtimeRef.current.ensureWritableSession(value.source);
        assertOwner(value, ticket);
        const assertPickerOwner = () => {
          if (picker.signal.aborted || !focusManager.isFocused()) throw new RequestCanceledError();
          if (!isLocalOwner(value, ticket)) throw new Error('站点或账号已变化，请重新确认后重试');
        };
        const { remainingFiles, options } = attachmentPickerOptions(kind, context, value.attachments);
        if (picker.signal.aborted) return;
        job.phase = 'selecting';
        onPickerOpening?.();
        return await withPickedAttachmentCopies(
          {
            ...options,
            signal: picker.signal
          },
          async (selected) => {
            job.phase = 'preparing';
            assertPickerOwner();
            if (selected.canceled) return;
            if (!operationIdle()) throw new Error('正在保存或发布，请稍后重新选择文件');
            if (remainingFiles !== undefined && selected.assets.length > remainingFiles)
              throw new Error(FILE_LIMIT_MESSAGE);
            const added: TopicDraftAttachment[] = [];
            for (const asset of selected.assets) {
              let file: TopicDraftAttachment | undefined;
              let cleanup: (() => void) | undefined;
              if (picker.signal.aborted) break;
              try {
                let normalizedAsset =
                  kind === 'image' && !asset.mimeType
                    ? { ...asset, mimeType: normalizeReplyImageAsset({ uri: asset.uri, name: asset.name }).mimeType }
                    : asset;
                if (kind === 'video') {
                  normalizedAsset = { ...asset, ...normalizeYaohuoVideoAsset(asset) };
                  if (
                    !focusManager.isFocused() ||
                    !(await confirmVideoCompatibility(asset.name, picker.signal)) ||
                    picker.signal.aborted
                  )
                    break;
                  assertPickerOwner();
                }
                if (kind === 'image' && context.source === 'linuxdo') {
                  setAttachmentProgress({ uri: asset.uri, event: { phase: 'preparing', indeterminate: true } });
                  const prepared = await prepareLinuxDoUploadImage(normalizedAsset, context, picker.signal);
                  normalizedAsset = { ...normalizedAsset, ...prepared.file };
                  cleanup = prepared.cleanup;
                }
                const size = Math.max(
                  normalizedAsset.size ?? 0,
                  knownTopicDraftAttachmentSize(normalizedAsset.uri) ?? 0
                );
                if (picker.signal.aborted) break;
                if (size > 0)
                  validateTopicAttachment(
                    {
                      ...normalizedAsset,
                      kind,
                      mimeType: normalizedAsset.mimeType || 'application/octet-stream',
                      size
                    },
                    context
                  );
                file = await persistTopicDraftAttachment({ draft: value, asset: normalizedAsset, kind });
                validateTopicAttachment(file, context);
                if (kind === 'yaohuo-file' && ['image/jpeg', 'image/jpg', 'image/png'].includes(file.mimeType))
                  await Image.getSize(file.uri);
              } catch (cause) {
                if (file) await removeTopicDraftAttachmentFile(value, file);
                if (picker.signal.aborted || cause instanceof RequestCanceledError) break;
                rejected.push(`${asset.name}：${errorMessage(cause)}`);
                continue;
              } finally {
                cleanup?.();
              }
              const accepted = file;
              try {
                assertPickerOwner();
                if (!operationIdle()) throw new Error('正在保存或发布，请稍后重新选择文件');
                if (change((current) => ({ ...current, attachments: [...current.attachments, accepted] })) === false)
                  throw new RequestCanceledError();
                added.push(accepted);
              } catch (cause) {
                await removeTopicDraftAttachmentFile(value, accepted);
                throw cause;
              }
            }
            if (added.length && draftRef.current?.id === value.id) await persist(draftRef.current);
            if (!isLocalOwner(value, ticket)) return;
            if (kind !== 'yaohuo-file' && added.length && !picker.signal.aborted) {
              assertOwner(value, ticket);
              return await uploadFiles(added, !hostInsert);
            }
          }
        );
      } catch (cause) {
        if (!picker.signal.aborted && !(cause instanceof RequestCanceledError) && isLocalOwner(owner))
          setError(errorMessage(cause));
      } finally {
        const { upload } = work.current;
        updateAttachmentWork({ upload });
        if (!upload && mounted.current) setAttachmentProgress(null);
        if (rejected.length && !picker.signal.aborted && isLocalOwner(owner))
          setError((current) => [rejected.join('\n'), current].filter(Boolean).join('\n'));
      }
    },
    [
      hasAttachmentWork,
      mounted,
      draftRef,
      setError,
      isLocalOwner,
      updateAttachmentWork,
      assertOwner,
      change,
      context,
      flush,
      persist,
      runtimeRef,
      uploadFiles,
      editContext,
      operationIdle
    ]
  );

  const removeAttachment = useCallback(
    async (file: TopicDraftAttachment) => {
      const value = draftRef.current;
      if (!value || hasAttachmentWork() || !operationIdle()) return;
      if (
        file.status === 'unknown' &&
        !(await confirmOnCurrentRoute(
          '移除上传记录',
          '请先核对远端文件。移除后将删除本机的待核对记录。',
          '已核对，移除记录',
          '取消',
          'destructive'
        ))
      )
        return;
      if (draftRef.current?.id !== value.id || hasAttachmentWork() || !operationIdle()) return;
      if (
        change((current) => ({
          ...current,
          attachments: current.attachments.filter((item) => item.uri !== file.uri)
        })) === false
      )
        return;
      try {
        if (draftRef.current) await persist(draftRef.current);
        await removeTopicDraftAttachmentFile(value, file);
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    [draftRef, hasAttachmentWork, setError, change, confirmOnCurrentRoute, persist, operationIdle]
  );

  return {
    hasAttachmentWork,
    pendingUpload,
    waitForUploads,
    attachmentPhase,
    attachmentProgress,
    isAttachmentUploadInProgress,
    cancelAttachmentUpload,
    uploadFiles,
    pickAttachments,
    removeAttachment
  };
}
