import { captureTopicDraftInput } from '@/domain/forum/topicDraftSchema';
import { YaohuoEditPasswordRequired, type YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';
import { sameDraftItems } from '@/domain/forum/structuredComposer';
import { useCallback, useEffect, useMemo } from 'react';
import {
  applyTopicEditReceipt,
  draftFromTopicEdit,
  emptyTopicDraft,
  hasTopicEditChanges,
  topicDraftTarget,
  type TopicCreationSource,
  type TopicDraft,
  type TopicEditContext,
  type TopicSubmissionAttempt
} from '@/domain/forum/topicComposer';
import type { ReadRecovery } from '@/forum/readRecovery';
import { readTopicDraftAndAttempt } from '@/platform/persistence/topicDrafts';
import { verifyTopicDraftAttachments } from '@/platform/media/topicDraftAttachments';
import { errorMessage } from '@/platform/network/errors';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { isUnresolvedSubmission, restoredSubmission } from '@/domain/forum/topicDraftState';
import type { TopicDraftBodySource } from './useTopicDraftPersistence';

type Scope = { source: TopicCreationSource | null; identityKey: string; target: string; editTopicId?: string };
type HydrationRequest = { verifiedEdit?: { key: string; sessionEpoch: number; context: TopicEditContext } };
type Run = { key: string; request: HydrationRequest; controller: AbortController };
type State = { key: string; request: HydrationRequest } & (
  | { phase: 'waiting' | 'requested' | 'ready' }
  | { phase: 'running'; run: Run }
  | { phase: 'failed'; editPassword?: { page: YaohuoTopicPage; sessionEpoch: number } }
  | { phase: 'verification-required'; message: string }
  | { phase: 'verification-requested' | 'verification-reading'; message: string; controller: AbortController }
);

function editVerificationAttempt(state: State) {
  return state.phase === 'verification-requested' || state.phase === 'verification-reading' ? state : undefined;
}
function isUntouchedEdit(draft: TopicDraft | null, attempt: TopicSubmissionAttempt | null) {
  return Boolean(
    draft?.edit &&
    draft.revision === 0 &&
    attempt?.draftId !== draft.id &&
    !draft.attachments.length &&
    !draft.pendingNodeSeekPolls.length &&
    !hasTopicEditChanges(draft)
  );
}

type RestoredTopicDraft = {
  stored: TopicDraft | null;
  draft: TopicDraft;
  attempt: TopicSubmissionAttempt | null;
  editing: TopicEditContext | null;
  bodySource: TopicDraftBodySource;
  untouchedEditBaseline: TopicDraft | null;
};

export function useTopicDraftHydration(input: {
  scope: Scope;
  sessionEpoch: number;
  getDraft(): TopicDraft | null;
  waitForPendingUpload(): Promise<unknown> | undefined;
  flush(): Promise<TopicDraft | null>;
  persist(value: TopicDraft): Promise<void>;
  readEditContext(
    source: TopicCreationSource,
    identityKey: string,
    topicId: string,
    signal: AbortSignal,
    verifiedEpoch?: number
  ): Promise<TopicEditContext>;
  captureEditVerification(scope: {
    source: TopicCreationSource;
    identityKey: string;
    target: string;
    sessionEpoch: number;
  }): {
    isCurrent(): boolean;
    open(message: string, recovery: ReadRecovery): void | Promise<boolean>;
  };
  reportVerificationError(cause: unknown): void;
  started(): void;
  restored(value: RestoredTopicDraft | null): void;
  failed(cause: unknown): void;
}) {
  const inputRef = useCommittedRef(input);
  const { source, identityKey, target, editTopicId } = input.scope;
  const key = useMemo(
    () => JSON.stringify({ source, identityKey, target, editTopicId }),
    [source, identityKey, target, editTopicId]
  );
  const keyRef = useCommittedRef(key);
  const [snapshot, current, publish] = useImmediateState<State>(() => ({ phase: 'waiting', key: '', request: {} }));
  const request = snapshot.request;
  const resumeVerifiedEdit = (context: TopicEditContext) => {
    const state = current.current;
    if (
      state.phase !== 'failed' ||
      state.key !== key ||
      keyRef.current !== key ||
      state.request !== request ||
      !state.editPassword ||
      state.editPassword.sessionEpoch !== inputRef.current.sessionEpoch ||
      context.source !== 'yaohuo' ||
      context.identityKey !== identityKey ||
      context.topicId !== editTopicId
    )
      return;
    publish({
      phase: 'requested',
      key,
      request: { verifiedEdit: { key, sessionEpoch: state.editPassword.sessionEpoch, context } }
    });
  };
  const retry = useCallback(() => {
    const state = current.current;
    if (
      keyRef.current !== key ||
      state.request !== request ||
      state.key !== key ||
      !['failed', 'ready', 'verification-required'].includes(state.phase)
    )
      return;
    publish({ phase: 'requested', key, request: {} });
  }, [current, key, keyRef, publish, request]);

  const recoverInitialEditRead = useCallback(async () => {
    const state = current.current;
    if (state.phase !== 'verification-required' || state.key !== key || keyRef.current !== key) return;
    const { scope, sessionEpoch } = inputRef.current;
    const { source, identityKey, target, editTopicId } = scope;
    if (!source || !editTopicId) return;
    const hasCurrentDraft = () => {
      const value = inputRef.current.getDraft();
      return value?.source === source && value.identityKey === identityKey && topicDraftTarget(value) === target;
    };
    if (hasCurrentDraft()) return;
    const access = inputRef.current.captureEditVerification({ source, identityKey, target, sessionEpoch });
    const controller = new AbortController();
    const owns = () =>
      keyRef.current === key &&
      !controller.signal.aborted &&
      editVerificationAttempt(current.current)?.controller === controller;
    const isCurrent = () => owns() && access.isCurrent() && !hasCurrentDraft();
    const cancel = () => {
      if (owns()) publish(state);
      controller.abort();
    };
    publish({ ...state, phase: 'verification-requested', controller });
    try {
      const accepted = await access.open(state.message, {
        queryKey: ['topic-edit-context', identityKey, editTopicId, sessionEpoch, controller],
        explicit: true,
        isCurrent,
        cancel,
        resume: async (signal) => {
          const pending = current.current;
          if (pending.phase !== 'verification-requested' || signal?.aborted || !isCurrent()) return 'stale';
          const reading = { ...pending, phase: 'verification-reading' as const };
          const attempt = new AbortController();
          // A foreground check can end while the verification page stays open.
          // Release its slot immediately, even if the transport settles after the next check.
          const release = () => {
            if (current.current === reading && owns()) publish(pending);
          };
          const abort = () => {
            release();
            attempt.abort();
          };
          controller.signal.addEventListener('abort', abort, { once: true });
          signal?.addEventListener('abort', abort, { once: true });
          publish(reading);
          try {
            const context = await inputRef.current.readEditContext(
              source,
              identityKey,
              editTopicId,
              attempt.signal,
              sessionEpoch
            );
            if (attempt.signal.aborted || !isCurrent()) return 'stale';
            publish({ phase: 'requested', key, request: { verifiedEdit: { key, sessionEpoch, context } } });
            controller.abort();
            return 'completed';
          } catch (cause) {
            if (attempt.signal.aborted || !isCurrent()) return 'stale';
            if (sourceErrorFromUnknown(source, cause).kind === 'verification-required') return 'verification-required';
            inputRef.current.reportVerificationError(cause);
            publish({ phase: 'failed', key, request: state.request });
            controller.abort();
            throw cause;
          } finally {
            controller.signal.removeEventListener('abort', abort);
            signal?.removeEventListener('abort', abort);
            release();
          }
        }
      });
      if (accepted === false) cancel();
    } catch (cause) {
      if (isCurrent()) inputRef.current.reportVerificationError(cause);
      cancel();
    }
  }, [current, inputRef, key, keyRef, publish]);

  useEffect(() => {
    const { source, identityKey, target, editTopicId } = inputRef.current.scope;
    if (!source) {
      publish({ phase: 'waiting', key, request });
      return;
    }
    const run: Run = { key, request, controller: new AbortController() };
    publish({ phase: 'running', key, request, run });
    const currentRequest = () => {
      const state = current.current;
      return state.key === key && state.request === request ? state : undefined;
    };
    const owns = () => {
      const pending = currentRequest();
      return (
        pending?.phase === 'running' &&
        pending.run === run &&
        !run.controller.signal.aborted &&
        keyRef.current === run.key
      );
    };
    inputRef.current.started();
    void (async () => {
      const previous = inputRef.current.getDraft();
      const upload = inputRef.current.waitForPendingUpload();
      if (upload) await upload;
      if (!owns()) return;
      if (previous?.source === source) await inputRef.current.flush();
      if (!owns()) return;
      if (!identityKey || identityKey.endsWith(':anonymous')) {
        inputRef.current.restored(null);
        if (owns()) publish({ phase: 'ready', key, request });
        return;
      }
      let { stored, attempt } = await readTopicDraftAndAttempt(source, identityKey, target);
      if (!owns()) return;
      let editing: TopicEditContext | null = null;
      const editEpoch = inputRef.current.sessionEpoch;
      const verified = request.verifiedEdit;
      const verifiedContext =
        verified?.key === run.key && verified.sessionEpoch === editEpoch ? verified.context : null;
      let untouched = isUntouchedEdit(stored, attempt);
      if (editTopicId && (!stored || (untouched && !isUnresolvedSubmission(attempt)))) {
        if (verifiedContext) {
          editing = verifiedContext;
        } else {
          const matchesInput = stored && captureTopicDraftInput(stored);
          const startingAttempt = attempt;
          const result = await inputRef.current
            .readEditContext(source, identityKey, editTopicId, run.controller.signal)
            .then(
              (context) => ({ kind: 'loaded' as const, context }),
              (cause: unknown) => ({ kind: 'failed' as const, cause })
            );
          if (!owns()) return;
          ({ stored, attempt } = await readTopicDraftAndAttempt(source, identityKey, target));
          if (!owns()) return;
          untouched = isUntouchedEdit(stored, attempt);
          if (result.kind === 'failed') {
            if (!stored) throw result.cause;
          } else if (
            !stored ||
            (untouched &&
              matchesInput?.(stored) &&
              startingAttempt?.id === attempt?.id &&
              startingAttempt?.status === attempt?.status)
          ) {
            editing = result.context;
          }
        }
      }
      const bodySource = editing ? 'remote' : stored ? 'local' : 'fresh';
      const draft = editing ? draftFromTopicEdit(editing, stored) : (stored ?? emptyTopicDraft(source, identityKey));
      let restored = await verifyTopicDraftAttachments(draft);
      if (!owns()) return;
      if (stored && attempt?.draftId === stored.id) restored = applyTopicEditReceipt(restored, attempt);
      if (stored && !sameDraftItems(restored.attachments, stored.attachments))
        restored = { ...restored, revision: stored.revision + 1 };
      if (editing && inputRef.current.sessionEpoch !== editEpoch) throw new Error('会话已变化，请重新加载编辑内容');
      inputRef.current.restored({
        stored,
        draft: restored,
        attempt: restoredSubmission(restored, attempt),
        editing,
        bodySource,
        untouchedEditBaseline: stored && untouched && restored.revision === stored.revision ? stored : null
      });
      if (!owns()) return;
      if (stored && restored.revision !== stored.revision) await inputRef.current.persist(restored);
      if (owns()) publish({ phase: 'ready', key, request });
    })().catch((cause) => {
      if (!owns()) return;
      if (source === 'yaohuo' && cause instanceof YaohuoEditPasswordRequired && cause.page.topicId === editTopicId) {
        publish({
          phase: 'failed',
          key,
          request,
          editPassword: { page: cause.page, sessionEpoch: inputRef.current.sessionEpoch }
        });
        return;
      }
      publish(
        editTopicId && sourceErrorFromUnknown(source, cause).kind === 'verification-required'
          ? { phase: 'verification-required', key, request, message: errorMessage(cause) }
          : { phase: 'failed', key, request }
      );
      if (keyRef.current === run.key && currentRequest()) inputRef.current.failed(cause);
    });
    return () => {
      run.controller.abort();
      const pending = currentRequest();
      if (pending) editVerificationAttempt(pending)?.controller.abort();
    };
  }, [current, inputRef, key, keyRef, publish, request]);
  return {
    loading:
      snapshot.key !== key ||
      snapshot.phase === 'waiting' ||
      snapshot.phase === 'requested' ||
      snapshot.phase === 'running',
    retry,
    resumeVerifiedEdit,
    editPasswordPage:
      snapshot.key === key && snapshot.phase === 'failed' && snapshot.editPassword?.sessionEpoch === input.sessionEpoch
        ? snapshot.editPassword.page
        : undefined,
    recoverInitialEditRead:
      snapshot.key === key && (snapshot.phase === 'verification-required' || editVerificationAttempt(snapshot))
        ? recoverInitialEditRead
        : undefined
  };
}
