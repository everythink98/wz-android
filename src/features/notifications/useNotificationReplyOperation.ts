import { useCallback, useRef, useState } from 'react';
import type { RequestDispatchState, UploadProgressEvent } from '@/platform/network/request';
import type { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type Scope = { identityKey: string; itemId: string; replySessionEpoch: number };
type Submission = ReturnType<typeof prepareForumReplySubmission>;
type Operation =
  | { phase: 'idle' }
  | { phase: 'confirmed'; controller: AbortController; scope: Scope }
  | {
      phase: 'uploading';
      controller: AbortController;
      scope: Scope;
      dispatchState: RequestDispatchState;
      progress?: UploadProgressEvent;
    }
  | {
      phase: 'sending';
      controller: AbortController;
      scope: Scope;
      settle: NonNullable<ReturnType<Submission['begin']>>;
      dispatchState: RequestDispatchState;
    };
type Confirmation = {
  content: string;
  controller: AbortController;
  scope: Scope;
  completed: Promise<void>;
  complete: () => void;
  fail: (error: unknown) => void;
};

export function useNotificationReplyOperation(getScope: () => Scope & { canAccessSource: boolean }) {
  const getScopeRef = useCommittedRef(getScope);
  const operation = useRef<Operation>({ phase: 'idle' });
  const confirmation = useRef<Confirmation | null>(null);
  const [snapshot, setSnapshot] = useState(operation.current);
  const publish = useCallback((next: Operation) => {
    operation.current = next;
    setSnapshot(next);
  }, []);
  const scopeCurrent = useCallback(
    (scope: Scope) => {
      const current = getScopeRef.current();
      return (
        current.canAccessSource &&
        current.identityKey === scope.identityKey &&
        current.itemId === scope.itemId &&
        current.replySessionEpoch === scope.replySessionEpoch
      );
    },
    [getScopeRef]
  );
  const hasOperation = useCallback(() => operation.current.phase !== 'idle', []);
  const owns = useCallback(
    (controller: AbortController) => {
      const current = operation.current;
      return (
        current.phase !== 'idle' &&
        current.controller === controller &&
        !controller.signal.aborted &&
        scopeCurrent(current.scope)
      );
    },
    [scopeCurrent]
  );
  const beginSend = useCallback(
    (scope: Scope, submission: Submission) => {
      if (operation.current.phase !== 'idle' || !scopeCurrent(scope)) return null;
      const settle = submission.begin();
      if (!settle) return null;
      const controller = new AbortController();
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      publish({ phase: 'sending', controller, settle, dispatchState, scope });
      return { controller, dispatchState, settle };
    },
    [publish, scopeCurrent]
  );
  const beginUpload = useCallback(
    (scope: Scope) => {
      if (operation.current.phase !== 'idle' || !scopeCurrent(scope)) return null;
      const controller = new AbortController();
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      publish({ phase: 'uploading', controller, scope, dispatchState });
      return { controller, dispatchState };
    },
    [publish, scopeCurrent]
  );
  const reportUploadProgress = useCallback(
    (controller: AbortController, progress: UploadProgressEvent) => {
      const current = operation.current;
      if (current.phase === 'uploading' && owns(controller)) publish({ ...current, progress });
    },
    [owns, publish]
  );
  const confirmed = useCallback(
    (controller: AbortController) => {
      const current = operation.current;
      if (current.phase === 'idle' || !owns(controller)) return;
      publish({ phase: 'confirmed', controller, scope: current.scope });
    },
    [owns, publish]
  );
  const finish = useCallback(
    (controller: AbortController) => {
      const current = operation.current;
      if (current.phase !== 'idle' && current.controller === controller) publish({ phase: 'idle' });
    },
    [publish]
  );
  const cancelConfirmation = useCallback(() => {
    const current = confirmation.current;
    confirmation.current = null;
    current?.controller.abort();
    current?.complete();
  }, []);
  const cancelChangedDraft = useCallback(
    (content: string) => {
      if (confirmation.current && confirmation.current.content !== content) cancelConfirmation();
    },
    [cancelConfirmation]
  );
  const beginConfirmation = useCallback(
    (content: string) => {
      if (confirmation.current) return null;
      const scope = getScopeRef.current();
      if (!scope.canAccessSource) return null;
      const controller = new AbortController();
      let complete!: () => void;
      let fail!: (error: unknown) => void;
      const completed = new Promise<void>((resolve, reject) => {
        complete = resolve;
        fail = reject;
      });
      const request: Confirmation = { content, controller, scope, completed, complete, fail };
      confirmation.current = request;
      return request;
    },
    [getScopeRef]
  );
  const consumeConfirmation = useCallback(
    (request: Confirmation) => {
      const current = confirmation.current;
      if (current !== request || request.controller.signal.aborted) return false;
      confirmation.current = null;
      request.controller.abort();
      const allowed = scopeCurrent(request.scope);
      if (!allowed) request.complete();
      return allowed;
    },
    [scopeCurrent]
  );
  const cancel = useCallback(
    (phase?: 'sending' | 'uploading') => {
      const current = operation.current;
      if (phase && phase !== current.phase) return;
      if (current.phase === 'sending') current.settle(current.dispatchState.mayHaveSent ? 'uncertain' : 'failed');
      if (current.phase !== 'idle') {
        current.controller.abort();
        if (current.phase !== 'uploading') publish({ phase: 'idle' });
      }
      cancelConfirmation();
    },
    [cancelConfirmation, publish]
  );
  return {
    busy: snapshot.phase !== 'idle',
    uploading: snapshot.phase === 'uploading',
    uploadProgress: snapshot.phase === 'uploading' ? snapshot.progress : undefined,
    hasOperation,
    owns,
    beginSend,
    beginUpload,
    reportUploadProgress,
    confirmed,
    finish,
    beginConfirmation,
    cancelChangedDraft,
    consumeConfirmation,
    cancelConfirmation,
    cancel
  };
}
