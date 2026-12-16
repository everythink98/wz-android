import { useLayoutEffect, useState } from 'react';
import type { RequestDispatchState, UploadProgressEvent } from '@/platform/network/request';
import type { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { useScopedVisit, type ScopedVisit } from '@/ui/hooks/useScopedVisit';

type Submission = ReturnType<typeof prepareForumReplySubmission>;
type Confirmation = ReturnType<typeof Promise.withResolvers<void>> & {
  content: string;
  visit: ScopedVisit;
  controller: AbortController;
};
type Operation =
  | { phase: 'idle' }
  | { phase: 'confirming'; request: Confirmation }
  | { phase: 'confirmed'; controller: AbortController; visit: ScopedVisit }
  | {
      phase: 'uploading';
      controller: AbortController;
      visit: ScopedVisit;
      progress?: UploadProgressEvent;
    }
  | {
      phase: 'sending';
      controller: AbortController;
      visit: ScopedVisit;
      settle: NonNullable<ReturnType<Submission['begin']>>;
      dispatchState: RequestDispatchState;
    };

function createReplyOperation(publish: (next: Operation) => void) {
  let operation: Operation = { phase: 'idle' };
  const commit = (next: Operation) => {
    operation = next;
    publish(next);
  };
  const owns = (controller: AbortController) =>
    'controller' in operation &&
    operation.controller === controller &&
    !controller.signal.aborted &&
    operation.visit.isCurrent();
  const cancelConfirmation = () => {
    if (operation.phase !== 'confirming') return;
    const { request } = operation;
    commit({ phase: 'idle' });
    request.controller.abort();
    request.resolve();
  };
  return {
    owns,
    cancelConfirmation,
    hasOperation: () => operation.phase !== 'idle',
    beginSend(visit: ScopedVisit, submission: Submission) {
      if (operation.phase !== 'idle' || !visit.isCurrent()) return null;
      const settle = submission.begin();
      if (!settle) return null;
      const controller = new AbortController();
      const dispatchState: RequestDispatchState = { mayHaveSent: false };
      commit({ phase: 'sending', controller, settle, dispatchState, visit });
      return { controller, dispatchState, settle };
    },
    beginUpload(visit: ScopedVisit) {
      if (operation.phase !== 'idle' || !visit.isCurrent()) return null;
      const controller = new AbortController();
      commit({ phase: 'uploading', controller, visit });
      return controller;
    },
    reportUploadProgress(controller: AbortController, progress: UploadProgressEvent) {
      if (operation.phase === 'uploading' && owns(controller)) commit({ ...operation, progress });
    },
    confirmed(controller: AbortController) {
      if (operation.phase === 'sending' && owns(controller))
        commit({ phase: 'confirmed', controller, visit: operation.visit });
    },
    finish(controller: AbortController) {
      if ('controller' in operation && operation.controller === controller) commit({ phase: 'idle' });
    },
    cancelChangedDraft(content: string) {
      if (operation.phase === 'confirming' && operation.request.content !== content) cancelConfirmation();
    },
    beginConfirmation(visit: ScopedVisit, content: string) {
      if (operation.phase !== 'idle' || !visit.isCurrent()) return null;
      const request = { content, visit, controller: new AbortController(), ...Promise.withResolvers<void>() };
      commit({ phase: 'confirming', request });
      return request;
    },
    consumeConfirmation(request: Confirmation) {
      if (operation.phase !== 'confirming' || operation.request !== request) return false;
      commit({ phase: 'idle' });
      if (request.visit.isCurrent()) return true;
      request.resolve();
      return false;
    },
    cancel(phase?: 'sending' | 'uploading') {
      const current = operation;
      if (phase && phase !== current.phase) return;
      if (current.phase === 'confirming') return cancelConfirmation();
      if (current.phase === 'idle') return;
      if (current.phase === 'sending') current.settle(current.dispatchState.mayHaveSent ? 'uncertain' : 'failed');
      // A canceled picker still owns its native result until it returns, but only within the same visit.
      if (current.phase !== 'uploading' || !current.visit.isCurrent()) commit({ phase: 'idle' });
      current.controller.abort();
    }
  };
}

export function useNotificationReplyOperation(scope: string | null) {
  const visit = useScopedVisit(scope);
  const [snapshot, publish] = useState<Operation>({ phase: 'idle' });
  const [reply] = useState(() => createReplyOperation(publish));
  useLayoutEffect(() => () => reply.cancel(), [reply, visit]);
  return {
    visit,
    reply,
    busy: snapshot.phase !== 'idle' && snapshot.phase !== 'confirming',
    uploading: snapshot.phase === 'uploading',
    uploadProgress: snapshot.phase === 'uploading' ? snapshot.progress : undefined
  };
}
