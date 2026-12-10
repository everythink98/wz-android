import { useCallback, useEffect, useRef, useState } from 'react';
import {
  topicDraftTarget,
  topicEditConflict,
  type TopicDraft,
  type TopicCreationSource,
  type TopicEditContext,
  type TopicSubmissionAttempt
} from '@/domain/forum/topicComposer';
import { errorMessage } from '@/platform/network/errors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { readTopicDraftAndAttempt, serializeTopicDraftInputSnapshot } from './useTopicDraftHydration';
import { TopicDraftConflictError } from './useTopicDraftPersistence';

type RemoteEditReplacement = {
  previous: TopicDraft;
  draft: TopicDraft;
  stored: TopicDraft;
  origin: { kind: 'hydration'; editing: TopicEditContext } | { kind: 'rules'; signal: AbortSignal };
  sessionEpoch: number;
  ownsFocus(): boolean;
  finish(result: RemoteEditReplacementResult): void;
  onReady(): void;
};
type RemoteEditReplacementResult = { kind: 'accepted' | 'canceled' } | { kind: 'failed'; cause: unknown };
type RemoteEditReplacementState = {
  phase: 'awaiting-editor' | 'checking-storage';
  request: RemoteEditReplacement;
};

export function useUntouchedTopicEditRebase(input: {
  isMounted(): boolean;
  captureFocus(): () => boolean;
  epoch(source: TopicCreationSource): number;
  ownsDraft(draft: TopicDraft): boolean;
  getDraft(): TopicDraft | null;
  clearBaseline(): void;
  installAttempt(attempt: TopicSubmissionAttempt): void;
  installRebasedDraft(draft: TopicDraft, stored: TopicDraft): void;
  showReconciledAttempt(attempt: TopicSubmissionAttempt): void;
  onStorageConflict(draftId: string): void;
  onRestoredEdit(editing: TopicEditContext): void;
  onRestorationFailure(cause: unknown): void;
  setError(message: string): void;
}) {
  const owner = useCommittedRef(input);
  const [remoteLift, setRemoteLift] = useState<RemoteEditReplacementState | null>(null);
  const currentRemoteLift = useRef<RemoteEditReplacementState | null>(null);
  const publishRemoteLift = useCallback(
    (state: RemoteEditReplacementState | null) => {
      currentRemoteLift.current = state;
      if (owner.current.isMounted()) setRemoteLift(state);
    },
    [owner]
  );
  const finishRemoteLift = useCallback(
    (request: RemoteEditReplacement, result: RemoteEditReplacementResult) => {
      if (currentRemoteLift.current?.request !== request) return;
      publishRemoteLift(null);
      request.finish(result);
    },
    [publishRemoteLift]
  );
  const cancelRemoteLift = useCallback(() => {
    const request = currentRemoteLift.current?.request;
    if (request) finishRemoteLift(request, { kind: 'canceled' });
  }, [finishRemoteLift]);
  const validateRemoteLift = useCallback(
    (request: RemoteEditReplacement) => {
      if (currentRemoteLift.current?.request !== request) return false;
      const { previous } = request;
      if (
        !request.ownsFocus() ||
        !owner.current.ownsDraft(previous) ||
        owner.current.epoch(previous.source) !== request.sessionEpoch
      ) {
        finishRemoteLift(request, { kind: 'canceled' });
        return false;
      }
      const current = owner.current.getDraft();
      if (current === previous) return true;
      owner.current.clearBaseline();
      if (current?.edit && request.draft.edit && topicEditConflict(current.edit.original, request.draft.edit.original))
        owner.current.setError('原站内容已更新，请先核对后再保存');
      finishRemoteLift(request, { kind: 'accepted' });
      return false;
    },
    [finishRemoteLift, owner]
  );
  const completeRemoteLift = useCallback(
    async (request: RemoteEditReplacement) => {
      if (currentRemoteLift.current?.phase !== 'awaiting-editor' || !validateRemoteLift(request)) return;
      publishRemoteLift({ phase: 'checking-storage', request });
      const { previous } = request;
      try {
        const { stored, attempt } = await readTopicDraftAndAttempt(
          previous.source,
          previous.identityKey,
          topicDraftTarget(previous)
        );
        if (!validateRemoteLift(request)) return;
        if (attempt?.status === 'sending' || attempt?.status === 'unknown') {
          owner.current.installAttempt(attempt);
        } else {
          owner.current.clearBaseline();
          if (
            !stored ||
            serializeTopicDraftInputSnapshot(stored) !== serializeTopicDraftInputSnapshot(request.stored)
          ) {
            owner.current.onStorageConflict(previous.id);
            owner.current.setError(new TopicDraftConflictError().message);
          } else if (attempt?.draftId === previous.id) {
            if (attempt.status !== 'saved' || attempt.revision === previous.revision)
              owner.current.showReconciledAttempt(attempt);
          } else {
            owner.current.installRebasedDraft(request.draft, stored);
          }
        }
        finishRemoteLift(request, { kind: 'accepted' });
      } catch (cause) {
        if (validateRemoteLift(request)) finishRemoteLift(request, { kind: 'failed', cause });
      }
    },
    [finishRemoteLift, publishRemoteLift, validateRemoteLift, owner]
  );
  const stageRemoteLift = useCallback(
    (input: Pick<RemoteEditReplacement, 'previous' | 'draft' | 'stored' | 'origin'>) => {
      const { origin } = input;
      const signal = origin.kind === 'rules' ? origin.signal : undefined;
      const ownsFocus = owner.current.captureFocus();
      if (signal?.aborted || !ownsFocus()) return Promise.resolve(false);
      cancelRemoteLift();
      return new Promise<boolean>((resolve, reject) => {
        const cancel = () => finishRemoteLift(request, { kind: 'canceled' });
        const request: RemoteEditReplacement = {
          ...input,
          sessionEpoch: owner.current.epoch(input.previous.source),
          ownsFocus,
          onReady: () => {
            void completeRemoteLift(request);
          },
          finish: (result) => {
            signal?.removeEventListener('abort', cancel);
            if (origin.kind === 'hydration') {
              if (result.kind === 'accepted') owner.current.onRestoredEdit(origin.editing);
              if (result.kind === 'failed') {
                owner.current.onRestorationFailure(result.cause);
                owner.current.setError(errorMessage(result.cause));
              }
            } else if (result.kind === 'failed') {
              reject(result.cause);
              return;
            }
            resolve(result.kind === 'accepted');
          }
        };
        signal?.addEventListener('abort', cancel, { once: true });
        publishRemoteLift({ phase: 'awaiting-editor', request });
      });
    },
    [cancelRemoteLift, completeRemoteLift, finishRemoteLift, publishRemoteLift, owner]
  );
  useEffect(() => () => cancelRemoteLift(), [cancelRemoteLift]);
  return { remoteLift, currentRemoteLift, validateRemoteLift, stageRemoteLift, cancelRemoteLift };
}
