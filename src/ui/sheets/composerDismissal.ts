type Request = { controller: AbortController; next?: () => void };
type ClosePhase =
  | { kind: 'idle' }
  | { kind: 'saving' | 'saved'; request: Request }
  | { kind: 'failed'; message: string; next?: () => void; edited?: true };

const idle: ClosePhase = { kind: 'idle' };

export function createComposerDismissal() {
  let phase: ClosePhase = idle;
  const listeners = new Set<() => void>();
  const publish = (next: ClosePhase) => {
    if (phase === next) return;
    phase = next;
    listeners.forEach((listener) => listener());
  };
  const currentRequest = () => (phase.kind === 'saving' || phase.kind === 'saved' ? phase.request : undefined);
  const reset = () => {
    const request = currentRequest();
    publish(idle);
    request?.controller.abort();
  };
  return {
    snapshot: () => phase,
    isClosing: () => composerIsClosing(phase),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset,
    close(
      save: ((signal: AbortSignal) => Promise<unknown>) | undefined,
      commit: () => void,
      useConfirmedDraft = false,
      onStart?: () => void
    ) {
      if (currentRequest()) return;
      const request: Request = {
        controller: new AbortController(),
        next: phase.kind === 'failed' && (!phase.edited || useConfirmedDraft) ? phase.next : undefined
      };
      publish({ kind: 'saving', request });
      onStart?.();
      const saved = () => {
        if (currentRequest() !== request) return;
        publish({ kind: 'saved', request });
        commit();
      };
      if (!save) return saved();
      void save(request.controller.signal).then(saved, (error: unknown) => {
        if (currentRequest() === request)
          publish({
            kind: 'failed',
            message: error instanceof Error ? error.message : '未能取得最新草稿，请重试',
            next: request.next
          });
      });
    },
    open(sameDocument: boolean, open: () => void) {
      const request = currentRequest();
      if (request && (!sameDocument || phase.kind === 'saved')) {
        request.next = open;
        return;
      }
      if (phase.kind === 'failed' && !sameDocument) return;
      reset();
      open();
    },
    back(run: () => void) {
      const request = currentRequest();
      if (!request) return false;
      request.next = run;
      return true;
    },
    edited() {
      if (phase.kind === 'failed' && phase.next && !phase.edited) publish({ ...phase, edited: true });
    },
    leaveRoute() {
      const request = currentRequest();
      if (request) delete request.next;
      if (phase.kind === 'failed' && phase.next) publish({ kind: 'failed', message: phase.message });
    },
    committedClosed() {
      const next = phase.kind === 'saved' ? phase.request.next : undefined;
      reset();
      next?.();
    }
  };
}

export type ComposerDismissal = ReturnType<typeof createComposerDismissal>;

export function composerIsClosing(phase: ClosePhase) {
  return phase.kind === 'saving' || phase.kind === 'saved';
}
