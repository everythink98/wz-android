import { topicDraftInputSnapshot } from '@/domain/forum/topicDraftSchema';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  topicDraftTarget,
  draftFromTopicEdit,
  topicEditConflict,
  type TopicDraft,
  type TopicCreationSource,
  type TopicEditContext,
  type TopicSubmissionAttempt
} from '@/domain/forum/topicComposer';
import { errorMessage } from '@/platform/network/errors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { readTopicDraftAndAttempt } from '@/platform/persistence/topicDrafts';
import { RequestCanceledError } from '@/platform/network/request';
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
  installAttempt(attempt: TopicSubmissionAttempt): void;
  installRebasedDraft(draft: TopicDraft, stored: TopicDraft): void;
  showReconciledAttempt(attempt: TopicSubmissionAttempt): void;
  onStorageConflict(draftId: string): void;
  onRestoredEdit(editing: TopicEditContext): void;
  onRestorationFailure(cause: unknown): void;
  setError(message: string): void;
}) {
  const owner = useCommittedRef(input);
  const baselineRef = useRef<{ draft: TopicDraft; snapshot: string } | null>(null);
  const retainBaseline = useCallback((draft: TopicDraft | null) => {
    baselineRef.current = draft ? { draft, snapshot: topicDraftInputSnapshot(draft) } : null;
  }, []);
  const hasBaseline = useCallback(
    (draft: TopicDraft | null) => Boolean(draft && baselineRef.current?.draft.id === draft.id),
    []
  );
  const localEditWins = useCallback(
    (current: TopicDraft | null, editing: TopicDraft['edit']) => {
      retainBaseline(null);
      if (current?.edit && editing && topicEditConflict(current.edit.original, editing.original))
        owner.current.setError('原站内容已更新，请先核对后再保存');
    },
    [owner, retainBaseline]
  );
  const storedForReplacement = useCallback(
    (
      previous: TopicDraft,
      snapshot: string,
      observed: Awaited<ReturnType<typeof readTopicDraftAndAttempt>>,
      phase: 'before-editor' | 'editor-ready'
    ) => {
      const { stored, attempt } = observed;
      if (attempt?.status === 'sending' || attempt?.status === 'unknown') {
        owner.current.installAttempt(attempt);
        return null;
      }
      const matches = Boolean(stored && topicDraftInputSnapshot(stored) === snapshot);
      const receipt = attempt?.draftId === previous.id ? attempt : null;
      if (
        (matches || phase === 'before-editor') &&
        receipt &&
        (receipt.status !== 'saved' || receipt.revision === previous.revision)
      )
        owner.current.showReconciledAttempt(receipt);
      if (!matches) {
        owner.current.onStorageConflict(previous.id);
        owner.current.setError(new TopicDraftConflictError().message);
      }
      if (!matches || receipt) retainBaseline(null);
      return matches && !receipt ? stored : null;
    },
    [owner, retainBaseline]
  );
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
      localEditWins(current, request.draft.edit);
      finishRemoteLift(request, { kind: 'accepted' });
      return false;
    },
    [finishRemoteLift, owner, localEditWins]
  );
  const completeRemoteLift = useCallback(
    async (request: RemoteEditReplacement) => {
      if (currentRemoteLift.current?.phase !== 'awaiting-editor' || !validateRemoteLift(request)) return;
      publishRemoteLift({ phase: 'checking-storage', request });
      const { previous } = request;
      try {
        const observed = await readTopicDraftAndAttempt(
          previous.source,
          previous.identityKey,
          topicDraftTarget(previous)
        );
        if (!validateRemoteLift(request)) return;
        const stored = storedForReplacement(
          previous,
          topicDraftInputSnapshot(request.stored),
          observed,
          'editor-ready'
        );
        if (stored) {
          retainBaseline(null);
          owner.current.installRebasedDraft(request.draft, stored);
        }
        finishRemoteLift(request, { kind: 'accepted' });
      } catch (cause) {
        if (validateRemoteLift(request)) finishRemoteLift(request, { kind: 'failed', cause });
      }
    },
    [storedForReplacement, finishRemoteLift, publishRemoteLift, validateRemoteLift, owner, retainBaseline]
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
  const reconcileRules = useCallback(
    async (value: TopicDraft, editing: TopicEditContext, signal: AbortSignal) => {
      const baseline = baselineRef.current;
      if (
        !baseline ||
        baseline.draft.id !== value.id ||
        baseline.draft.source !== editing.source ||
        baseline.draft.identityKey !== editing.identityKey ||
        baseline.draft.edit?.topicId !== editing.topicId
      )
        return;
      const currentUnchanged = () => {
        const current = owner.current.getDraft();
        if (
          current &&
          current.id === baseline.draft.id &&
          current.revision === baseline.draft.revision &&
          topicDraftInputSnapshot(current) === baseline.snapshot
        )
          return current;
        localEditWins(current, editing);
        return null;
      };
      if (!currentUnchanged()) return;
      const observed = await readTopicDraftAndAttempt(value.source, value.identityKey, topicDraftTarget(value));
      if (signal.aborted) throw new Error('编辑读取已失效');
      if (!owner.current.ownsDraft(value)) throw new Error('站点或账号已变化，请重新确认后重试');
      if (baselineRef.current !== baseline) return;
      const previous = currentUnchanged();
      if (!previous) return;
      const stored = storedForReplacement(previous, baseline.snapshot, observed, 'before-editor');
      if (!stored) return;
      const draft = draftFromTopicEdit(editing, stored);
      if (!(await stageRemoteLift({ previous, draft, stored, origin: { kind: 'rules', signal } })))
        throw new RequestCanceledError();
    },
    [owner, localEditWins, storedForReplacement, stageRemoteLift]
  );
  useEffect(() => () => cancelRemoteLift(), [cancelRemoteLift]);
  return {
    remoteLift,
    currentRemoteLift,
    validateRemoteLift,
    stageRemoteLift,
    cancelRemoteLift,
    retainBaseline,
    hasBaseline,
    reconcileRules
  };
}
