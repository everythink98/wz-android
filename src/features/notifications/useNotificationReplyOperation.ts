import { useState } from 'react';
import type { RequestDispatchState, UploadProgressEvent } from '@/platform/network/request';
import type { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type Scope = { identityKey: string; itemId: string; replySessionEpoch: number };
type ReplyScope = Scope & { canAccessSource: boolean };
type Submission = ReturnType<typeof prepareForumReplySubmission>;
type Operation =
  | { phase: 'idle' }
  | { phase: 'confirmed'; controller: AbortController; scope: Scope }
  | {
      phase: 'uploading';
      controller: AbortController;
      scope: Scope;
      progress?: UploadProgressEvent;
    }
  | {
      phase: 'sending';
      controller: AbortController;
      scope: Scope;
      settle: NonNullable<ReturnType<Submission['begin']>>;
      dispatchState: RequestDispatchState;
    };
type Confirmation = ReturnType<typeof Promise.withResolvers<void>> & { content: string; scope: Scope };

function createReplyOperation(getScope: () => ReplyScope, publish: (next: Operation) => void) {
  let operation: Operation = { phase: 'idle' };
  let confirmation: Confirmation | null = null;
  const commit = (next: Operation) => {
    operation = next;
    publish(next);
  };
  const scopeCurrent = (scope: Scope) => {
    const current = getScope();
    return (
      current.canAccessSource &&
      current.identityKey === scope.identityKey &&
      current.itemId === scope.itemId &&
      current.replySessionEpoch === scope.replySessionEpoch
    );
  };
  const owns = (controller: AbortController) =>
    operation.phase !== 'idle' &&
    operation.controller === controller &&
    !controller.signal.aborted &&
    scopeCurrent(operation.scope);
  const cancelConfirmation = () => {
    const current = confirmation;
    confirmation = null;
    current?.resolve();
  };
  return {
    owns,
    cancelConfirmation,
    hasOperation: () => operation.phase !== 'idle',
    ownsReceipt(identityKey: string, replySessionEpoch: number) {
      const current = getScope();
      return current.identityKey === identityKey && current.replySessionEpoch === replySessionEpoch;
    },
    beginSend(scope: Scope, submission: Submission) {
      if (operation.phase !== 'idle' || !scopeCurrent(scope)) return null;
      const settle = submission.begin();
      if (!settle) return null;
      const controller = new AbortController();
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      commit({ phase: 'sending', controller, settle, dispatchState, scope });
      return { controller, dispatchState, settle };
    },
    beginUpload(scope: Scope) {
      if (operation.phase !== 'idle' || !scopeCurrent(scope)) return null;
      const controller = new AbortController();
      commit({ phase: 'uploading', controller, scope });
      return controller;
    },
    reportUploadProgress(controller: AbortController, progress: UploadProgressEvent) {
      if (operation.phase === 'uploading' && owns(controller)) commit({ ...operation, progress });
    },
    confirmed(controller: AbortController) {
      if (operation.phase !== 'idle' && owns(controller))
        commit({ phase: 'confirmed', controller, scope: operation.scope });
    },
    finish(controller: AbortController) {
      if (operation.phase !== 'idle' && operation.controller === controller) commit({ phase: 'idle' });
    },
    cancelChangedDraft(content: string) {
      if (confirmation && confirmation.content !== content) cancelConfirmation();
    },
    beginConfirmation(content: string) {
      if (confirmation) return null;
      const scope = getScope();
      if (!scope.canAccessSource) return null;
      confirmation = { content, scope, ...Promise.withResolvers<void>() };
      return confirmation;
    },
    consumeConfirmation(request: Confirmation) {
      if (confirmation !== request) return false;
      confirmation = null;
      const allowed = scopeCurrent(request.scope);
      if (!allowed) request.resolve();
      return allowed;
    },
    cancel(phase?: 'sending' | 'uploading') {
      const current = operation;
      if (phase && phase !== current.phase) return;
      if (current.phase === 'sending') current.settle(current.dispatchState.mayHaveSent ? 'uncertain' : 'failed');
      if (current.phase !== 'idle') {
        current.controller.abort();
        if (current.phase !== 'uploading') commit({ phase: 'idle' });
      }
      cancelConfirmation();
    }
  };
}

export function useNotificationReplyOperation(scope: ReplyScope) {
  const scopeRef = useCommittedRef(scope);
  const [snapshot, publish] = useState<Operation>({ phase: 'idle' });
  const [reply] = useState(() => createReplyOperation(() => scopeRef.current, publish));
  return {
    reply,
    busy: snapshot.phase !== 'idle',
    uploading: snapshot.phase === 'uploading',
    uploadProgress: snapshot.phase === 'uploading' ? snapshot.progress : undefined
  };
}
