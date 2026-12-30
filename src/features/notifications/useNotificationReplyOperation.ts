import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { useLayoutEffect, useState } from 'react';
import type { UploadProgressEvent } from '@/platform/network/request';
import type { prepareForumReplySubmission } from '@/forum/forumReplySubmission';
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
    };

function createReplyOperation(active: { readonly current: Operation }, commit: (next: Operation) => void) {
  const owns = (controller: AbortController) =>
    'controller' in active.current &&
    active.current.controller === controller &&
    !controller.signal.aborted &&
    active.current.visit.isCurrent();
  const cancelConfirmation = () => {
    if (active.current.phase !== 'confirming') return;
    const { request } = active.current;
    commit({ phase: 'idle' });
    request.controller.abort();
    request.resolve();
  };
  return {
    owns,
    cancelConfirmation,
    hasOperation: () => active.current.phase !== 'idle',
    beginSend(visit: ScopedVisit, submission: Submission, approval?: 'retry-confirmed') {
      if (active.current.phase !== 'idle' || !visit.isCurrent()) return null;
      const attempt = submission.begin(approval);
      if (!attempt) return null;
      const controller = new AbortController();
      commit({ phase: 'sending', controller, visit });
      return { controller, ...attempt };
    },
    beginUpload(visit: ScopedVisit) {
      if (active.current.phase !== 'idle' || !visit.isCurrent()) return null;
      const controller = new AbortController();
      commit({ phase: 'uploading', controller, visit });
      return controller;
    },
    reportUploadProgress(controller: AbortController, progress: UploadProgressEvent) {
      if (active.current.phase === 'uploading' && owns(controller)) commit({ ...active.current, progress });
    },
    confirmed(controller: AbortController) {
      if (active.current.phase === 'sending' && owns(controller))
        commit({ phase: 'confirmed', controller, visit: active.current.visit });
    },
    finish(controller: AbortController) {
      if ('controller' in active.current && active.current.controller === controller) commit({ phase: 'idle' });
    },
    cancelChangedDraft(content: string) {
      if (active.current.phase === 'confirming' && active.current.request.content !== content) cancelConfirmation();
    },
    beginConfirmation(visit: ScopedVisit, content: string) {
      if (active.current.phase !== 'idle' || !visit.isCurrent()) return null;
      const request = { content, visit, controller: new AbortController(), ...Promise.withResolvers<void>() };
      commit({ phase: 'confirming', request });
      return request;
    },
    consumeConfirmation(request: Confirmation) {
      if (active.current.phase !== 'confirming' || active.current.request !== request) return false;
      commit({ phase: 'idle' });
      if (request.visit.isCurrent()) return true;
      request.resolve();
      return false;
    },
    cancel(phase?: 'sending' | 'uploading') {
      const current = active.current;
      if (phase && phase !== current.phase) return;
      if (current.phase === 'confirming') return cancelConfirmation();
      if (current.phase === 'idle') return;
      // The delivery owns settlement, including aborts after dispatch.
      // A canceled picker still owns its native result until it returns, but only within the same visit.
      if (current.phase !== 'uploading' || !current.visit.isCurrent()) commit({ phase: 'idle' });
      current.controller.abort();
    }
  };
}

export function useNotificationReplyOperation(scope: string | null) {
  const visit = useScopedVisit(scope);
  const [snapshot, active, publish] = useImmediateState<Operation>({ phase: 'idle' });
  const [reply] = useState(() => createReplyOperation(active, publish));
  useLayoutEffect(() => () => reply.cancel(), [reply, visit]);
  return {
    visit,
    reply,
    busy: snapshot.phase !== 'idle' && snapshot.phase !== 'confirming',
    uploading: snapshot.phase === 'uploading',
    uploadProgress: snapshot.phase === 'uploading' ? snapshot.progress : undefined
  };
}
