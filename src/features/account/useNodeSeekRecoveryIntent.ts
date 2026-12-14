import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { ReadRecovery } from '@/platform/query/readRecovery';

type NodeSeekLoginCheck = { requestId: number };
type NodeSeekForegroundRead = Pick<SessionRuntimeSnapshot, 'identityKey' | 'sessionEpoch'> & {
  surfaceGeneration: number;
};
type NodeSeekRecoveryIntent =
  | { phase: 'consumed' }
  | { phase: 'pending'; recovery: ReadRecovery }
  | { phase: 'checking'; check: NodeSeekLoginCheck; recovery: ReadRecovery | null }
  | { phase: 'replaced'; check: NodeSeekLoginCheck; recovery: ReadRecovery }
  | {
      phase: 'resuming';
      check: NodeSeekLoginCheck;
      recovery: ReadRecovery;
      scope: NodeSeekForegroundRead;
      controller: AbortController;
    };

export function useNodeSeekRecoveryIntent() {
  const current = useRef<NodeSeekRecoveryIntent>({ phase: 'consumed' });
  const [snapshot, setSnapshot] = useState(current.current);
  const publish = useCallback((next: NodeSeekRecoveryIntent) => {
    const previous = current.current;
    current.current = next;
    if (previous.phase === 'resuming') previous.controller.abort();
    setSnapshot(next);
  }, []);
  useLayoutEffect(
    () => () => {
      const intent = current.current;
      current.current = { phase: 'consumed' };
      if (intent.phase === 'resuming') intent.controller.abort();
      if (intent.phase !== 'consumed') intent.recovery?.cancel?.();
    },
    []
  );
  const request = useCallback(
    (recovery: ReadRecovery, allowed: boolean) => {
      const intent = current.current;
      const previous = intent.phase === 'consumed' ? null : intent.recovery;
      if (previous === recovery) return 'duplicate';
      if (!allowed || recovery.isCurrent?.() === false || (previous && previous.isCurrent?.() !== false))
        return 'rejected';
      publish(
        'check' in intent ? { phase: 'replaced', check: intent.check, recovery } : { phase: 'pending', recovery }
      );
      previous?.cancel?.();
      return 'accepted';
    },
    [publish]
  );
  const begin = useCallback(
    (requestId: number) => {
      const intent = current.current;
      if ('check' in intent) return null;
      const check = { requestId };
      const recovery = intent.phase === 'pending' ? intent.recovery : null;
      publish({ phase: 'checking', check, recovery });
      return { check, recovery };
    },
    [publish]
  );
  const owns = useCallback((check: NodeSeekLoginCheck) => {
    const intent = current.current;
    return (intent.phase === 'checking' || intent.phase === 'resuming') && intent.check === check;
  }, []);
  const beginResume = useCallback(
    (check: NodeSeekLoginCheck, scope: NodeSeekForegroundRead) => {
      const intent = current.current;
      if (intent.phase !== 'checking' || intent.check !== check || !intent.recovery) return null;
      const controller = new AbortController();
      publish({ phase: 'resuming', check, recovery: intent.recovery, scope, controller });
      return controller.signal;
    },
    [publish]
  );
  const resumeScope = useCallback(() => {
    const intent = current.current;
    return intent.phase === 'resuming' && !intent.controller.signal.aborted ? intent.scope : undefined;
  }, []);
  const settle = useCallback(
    (check?: NodeSeekLoginCheck) => {
      const intent = current.current;
      if (!('check' in intent) || (check && intent.check !== check)) return false;
      publish(intent.recovery ? { phase: 'pending', recovery: intent.recovery } : { phase: 'consumed' });
      return true;
    },
    [publish]
  );
  const clear = useCallback(
    (canceled: boolean) => {
      const intent = current.current;
      if (intent.phase === 'consumed') return;
      publish({ phase: 'consumed' });
      if (canceled) intent.recovery?.cancel?.();
    },
    [publish]
  );
  return {
    checking: 'check' in snapshot,
    pending: snapshot.phase !== 'consumed' && snapshot.recovery !== null,
    request,
    begin,
    owns,
    beginResume,
    resumeScope,
    settle,
    clear
  };
}
