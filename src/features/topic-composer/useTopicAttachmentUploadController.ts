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

export type UploadReceipt = {
  file: TopicDraftAttachment;
  patch: Pick<TopicDraftAttachment, 'status' | 'markup' | 'error'>;
};

// The panel owns its own placeholder. The editor toolbar already created one before opening the picker.
type InsertionOwner = 'panel' | 'editor';

type AttachmentWork = {
  picker?: { abort: AbortController; phase: 'preparing' | 'selecting'; insertionOwner: InsertionOwner };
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
  editorScope,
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
  saveAttachments,
  flushBeforePick,
  addAttachment,
  setError,
  requestAccess,
  captureLinuxDoVerification
}: {
  active: boolean;
  editorScope: string;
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
  saveAttachments(owner: TopicDraft, receipt?: UploadReceipt): Promise<void>;
  flushBeforePick(insertionOwner: InsertionOwner): Promise<TopicDraft | null>;
  addAttachment(file: TopicDraftAttachment): boolean | void;
  setError: Dispatch<SetStateAction<string>>;
  requestAccess(value: TopicDraft): Promise<{ ticket: WritableSessionTicket; fetcher: Fetcher; userAgent: string }>;
  captureLinuxDoVerification(): (value: TopicDraft, message: string, ticket?: WritableSessionTicket) => void;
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
  useLayoutEffect(() => () => cancelInterruptedWork('owner-changed'), [editorScope, cancelInterruptedWork]);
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
  function updateAttachmentWork(next: AttachmentWork) {
    work.current = next;
    if (!mounted.current) return;
    const pickerPhase = next.picker?.insertionOwner === 'editor' ? 'editor-picking' : 'picking';
    setAttachmentPhase(next.upload?.phase ?? (next.picker ? pickerPhase : 'idle'));
  }
  const [attachmentProgress, setAttachmentProgress] = useState<{ uri: string; event: UploadProgressEvent } | null>(
    null
  );
  function uploadFiles(files: TopicDraftAttachment[], insertionOwner: InsertionOwner) {
    if (work.current.upload || !operationIdle()) return Promise.resolve(undefined);
    const value = draftRef.current;
    if (!value || !context || context.source !== value.source || !isLocalOwner(value))
      return Promise.resolve(undefined);
    if (value.edit && !editContext?.permissions.body) return Promise.resolve(undefined);
    const abort = new AbortController();
    const requiresReview = needsUploadReview(files, value.attachments);
    const showVerification = captureLinuxDoVerification();
    const promise = (async () => {
      const markups: string[] = [];
      let pendingVerification: { message: string; ticket: WritableSessionTicket } | undefined;
      try {
        const bed = requiresReview
          ? await confirmUploadRetry(
              value.source === 'yaohuo' && files.every((file) => file.kind === 'image'),
              abort.signal
            )
          : 'auto';
        if (!bed || abort.signal.aborted || (requiresReview && !isLocalOwner(value))) return;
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
          const record = (patch: UploadReceipt['patch']) => saveAttachments(value, { file: currentFile, patch });
          if (knownTopicDraftAttachmentSize(currentFile.uri) !== currentFile.size) {
            const unknown = currentFile.status === 'unknown';
            const message = unknown ? UNKNOWN_UPLOAD_FILE_MISSING : '本机附件已丢失或变化，请重新选择文件';
            await record({ status: unknown ? 'unknown' : 'failed', error: message });
            throw new Error(message);
          }
          await record({ status: 'uploading', error: undefined });
          const dispatchState: RequestDispatchState = { mayHaveSent: false };
          let confirmedMarkup: string | undefined;
          let placeholder: { editor: StructuredReplyComposerHandle; id: string } | undefined;
          try {
            if (insertionOwner === 'panel') {
              const editor = editorRef.current;
              if (!editor) throw new Error('编辑器尚未就绪，请稍后上传');
              placeholder = { editor, id: await editor.beginImageUpload() };
              assertOwner(value, access.ticket);
            }
            const markup = await uploadTopicAttachment({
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
            await record({ status: 'uploaded', markup, error: undefined });
            if (abort.signal.aborted) break;
            assertOwner(value, access.ticket);
            if (placeholder) {
              // The editor owns cleanup once it receives the link, even if its acknowledgement is lost.
              const { editor, id } = placeholder;
              placeholder = undefined;
              await editor.finishImageUpload(id, markup);
            } else markups.push(markup);
            await saveAttachments(value);
          } catch (cause) {
            // Only an explicit request rejection confirms that an upload did not succeed.
            // Timeout/conflict responses, 5xx and a lost response still require reconciliation.
            const detail = errorMessage(cause);
            if (confirmedMarkup) {
              if (!abort.signal.aborted && ownsVisibleDraft(value))
                setError('附件已上传，可从上传记录再次插入：' + detail);
              break;
            }
            const canceled = abort.signal.aborted || cause instanceof RequestCanceledError;
            const unknown = currentFile.status === 'unknown' || uploadOutcomeIsUnknown(dispatchState, cause);
            const verificationRequired =
              value.source === 'linuxdo' && sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required';
            let receiptError = detail;
            if (unknown) {
              receiptError =
                (!canceled && !dispatchState.mayHaveSent) || isConfirmedUploadRejection(cause)
                  ? `${detail}\n上次${UNKNOWN_UPLOAD_MESSAGE}`
                  : UNKNOWN_UPLOAD_MESSAGE;
            }
            const message = verificationRequired && unknown ? `${detail}；${UNKNOWN_UPLOAD_MESSAGE}` : receiptError;
            const status = unknown ? 'unknown' : abort.signal.aborted ? 'queued' : 'failed';
            await record({ status, error: status === 'queued' ? undefined : receiptError });
            if ((!abort.signal.aborted || unknown) && ownsVisibleDraft(value)) setError(message);
            if (verificationRequired && !abort.signal.aborted) pendingVerification = { message, ticket: access.ticket };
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
  }

  const isAttachmentUploadInProgress = useCallback(() => {
    const { upload, picker } = work.current;
    return Boolean(upload || picker?.insertionOwner === 'panel');
  }, []);
  const cancelAttachmentUpload = useCallback(() => {
    const { upload, picker } = work.current;
    (upload ?? picker)?.abort.abort();
  }, []);

  async function pickAttachments(
    kind: TopicDraftAttachment['kind'],
    insertionOwner: InsertionOwner,
    onPickerOpening?: () => void
  ) {
    const owner = draftRef.current;
    if (!owner || !context || hasAttachmentWork() || !operationIdle()) return;
    const picker = new AbortController();
    const job: NonNullable<AttachmentWork['picker']> = { abort: picker, phase: 'preparing', insertionOwner };
    updateAttachmentWork({ ...work.current, picker: job });
    setError('');
    const rejected: string[] = [];
    try {
      const value = await flushBeforePick(insertionOwner);
      if (!value || value.id !== owner.id || picker.signal.aborted || !isLocalOwner(owner)) return;
      if (value.edit && !editContext?.permissions.body) throw new Error('原站不允许编辑正文');
      if (kind !== 'yaohuo-file' && value.attachments.some((file) => file.status === 'unknown'))
        throw new Error('请先在上传记录中核对上次上传结果');
      if (kind === 'video' && value.source !== 'yaohuo') throw new Error('当前站点不支持上传视频');
      const ticket = await runtimeRef.current.ensureWritableSession(value.source);
      const assertPickerOwner = () => {
        if (picker.signal.aborted || !focusManager.isFocused()) throw new RequestCanceledError();
        assertOwner(value, ticket);
      };
      const { remainingFiles, options } = attachmentPickerOptions(kind, context, value.attachments);
      assertPickerOwner();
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
              const size = Math.max(normalizedAsset.size ?? 0, knownTopicDraftAttachmentSize(normalizedAsset.uri) ?? 0);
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
              if (addAttachment(accepted) === false) throw new RequestCanceledError();
              added.push(accepted);
            } catch (cause) {
              await removeTopicDraftAttachmentFile(value, accepted);
              throw cause;
            }
          }
          if (!added.length) return;
          await saveAttachments(value);
          if (kind === 'yaohuo-file' || picker.signal.aborted || !isLocalOwner(value, ticket)) return;
          assertOwner(value, ticket);
          return await uploadFiles(added, insertionOwner);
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
  }

  return {
    hasAttachmentWork,
    pendingUpload,
    waitForUploads,
    attachmentPhase,
    attachmentProgress,
    isAttachmentUploadInProgress,
    cancelAttachmentUpload,
    uploadFiles,
    pickAttachments
  };
}
