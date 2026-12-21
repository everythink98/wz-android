import type { AuthSurfaceTicket } from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { errorMessage } from '@/platform/network/errors';
import { nodeSeekAfterCheck, resumeVerifiedRead } from './verificationRecovery';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { isSameSessionScope, type SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { ReadRecovery } from '@/platform/query/readRecovery';

type NodeSeekLoginCheck = Pick<SessionRuntimeSnapshot, 'identityKey' | 'sessionEpoch'> & {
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
      controller: AbortController;
    };

export function useNodeSeekRecoveryIntent() {
  const current = useRef<NodeSeekRecoveryIntent>({ phase: 'consumed' });
  const [snapshot, setSnapshot] = useState(current.current);
  const publish = useCallback((next: NodeSeekRecoveryIntent) => {
    const previous = current.current;
    current.current = next;
    setSnapshot(next);
    if (previous.phase === 'resuming') previous.controller.abort();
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
      if (!allowed || !recovery.isCurrent() || previous?.isCurrent()) return 'rejected';
      publish(
        'check' in intent ? { phase: 'replaced', check: intent.check, recovery } : { phase: 'pending', recovery }
      );
      previous?.cancel?.();
      return 'accepted';
    },
    [publish]
  );
  const settle = useCallback(
    (check?: NodeSeekLoginCheck) => {
      const intent = current.current;
      if (!('check' in intent) || (check && intent.check !== check)) return;
      publish(intent.recovery ? { phase: 'pending', recovery: intent.recovery } : { phase: 'consumed' });
    },
    [publish]
  );
  const begin = useCallback(
    (scope: NodeSeekLoginCheck) => {
      const intent = current.current;
      if ('check' in intent) return null;
      const check = { ...scope };
      const recovery = intent.phase === 'pending' ? intent.recovery : null;
      publish({ phase: 'checking', check, recovery });
      return {
        recovery,
        isCurrent() {
          const active = current.current;
          return (active.phase === 'checking' || active.phase === 'resuming') && active.check === check;
        },
        resume() {
          const active = current.current;
          if (active.phase !== 'checking' || active.check !== check || !recovery) return 'stale' as const;
          const controller = new AbortController();
          publish({ phase: 'resuming', check, recovery, controller });
          return resumeVerifiedRead({ site: 'nodeseek', read: recovery }, controller.signal);
        },
        settle: () => settle(check)
      };
    },
    [publish, settle]
  );
  const check = useCallback(
    async ({
      currentSurface,
      readSessionRuntimeSnapshot,
      checkNodeSeekAccount,
      close,
      requireVerification,
      notify
    }: {
      currentSurface: () => AuthSurfaceTicket | null;
      readSessionRuntimeSnapshot: (source: 'nodeseek') => SessionRuntimeSnapshot;
      checkNodeSeekAccount: (
        isCurrent: () => boolean,
        recoveringRead: boolean
      ) => Promise<Pick<AccountReconcileResult, 'status'>>;
      close: (reason: 'cancel' | 'success') => void;
      requireVerification: (message: string) => void;
      notify: (message: string) => void;
    }) => {
      const surface = currentSurface();
      if (!surface) return false;
      const initial = readSessionRuntimeSnapshot('nodeseek');
      const operation = begin({
        identityKey: initial.identityKey,
        sessionEpoch: initial.sessionEpoch,
        surfaceGeneration: surface.generation
      });
      if (!operation) return false;
      const { recovery } = operation;
      const isCurrent = () => operation.isCurrent() && currentSurface() === surface;
      try {
        const accountResult = await checkNodeSeekAccount(isCurrent, Boolean(recovery));
        if (!isCurrent()) return false;
        const next = nodeSeekAfterCheck(
          accountResult.status,
          recovery,
          !recovery || isSameSessionScope(readSessionRuntimeSnapshot('nodeseek'), initial)
        );
        if (next === 'wait') return false;
        if (next !== 'resume') {
          close(next === 'cancel' ? 'cancel' : 'success');
          return next === 'signed-in';
        }

        // The retained login view can still change Cookies. Only foreground reads may use this observation.
        const outcome = await operation.resume();
        if (!isCurrent()) return false;
        const resumed = readSessionRuntimeSnapshot('nodeseek');
        if (outcome === 'stale' || !isSameSessionScope(resumed, initial)) {
          close('cancel');
          return false;
        }
        if (outcome === 'completed') {
          close('success');
          return true;
        }
        if (outcome === 'verification-required') {
          const message = 'NodeSeek 验证仍未生效，请继续验证后再次检测。';
          requireVerification(message);
          notify(message);
        } else if (outcome === 'failed') {
          notify('NodeSeek 原页面恢复失败，请返回原页面重试。');
        }
        return false;
      } catch (error) {
        if (isCurrent()) notify('NodeSeek 原页面恢复失败：' + errorMessage(error));
        return false;
      } finally {
        operation.settle();
      }
    },
    [begin]
  );
  const resumeScope = useCallback(() => {
    const intent = current.current;
    return intent.phase === 'resuming' && !intent.controller.signal.aborted ? intent.check : undefined;
  }, []);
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
    check,
    resumeScope,
    interrupt: settle,
    clear
  };
}
