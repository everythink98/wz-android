import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { useLayoutEffect, useState } from 'react';
import type { UploadProgressEvent } from '@/platform/network/request';
import { useScopedVisit, type ScopedVisit } from '@/ui/hooks/useScopedVisit';

type Start =
  | { phase: 'confirming'; content: string }
  | { phase: 'uploading'; progress?: UploadProgressEvent }
  | { phase: 'sending' };
type Operation =
  { phase: 'idle' } | ((Start | { phase: 'confirmed' }) & { controller: AbortController; visit: ScopedVisit });

function createReplyOperation(active: { readonly current: Operation }, commit: (next: Operation) => void) {
  const owns = (controller: AbortController) =>
    'controller' in active.current &&
    active.current.controller === controller &&
    !controller.signal.aborted &&
    active.current.visit.isCurrent();
  function cancel(phase?: Start['phase']) {
    const current = active.current;
    if (current.phase === 'idle' || (phase && current.phase !== phase)) return;
    // A canceled picker owns its native result until it returns, but only within the same visit.
    if (current.phase !== 'uploading' || !current.visit.isCurrent()) commit({ phase: 'idle' });
    current.controller.abort();
  }
  return {
    owns,
    cancel,
    begin(visit: ScopedVisit, operation: Start) {
      if (active.current.phase !== 'idle' || !visit.isCurrent()) return;
      const controller = new AbortController();
      commit({ ...operation, controller, visit });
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
      if (active.current.phase === 'confirming' && active.current.content !== content) cancel('confirming');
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
