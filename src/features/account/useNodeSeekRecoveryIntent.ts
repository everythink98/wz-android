import { useEffect, useReducer, useRef } from 'react';
import type { AuthSurfaceTicket } from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { isSameSessionScope, type SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { errorMessage } from '@/platform/network/errors';
import type { ReadRecovery } from '@/forum/readRecovery';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { nodeSeekAfterCheck, resumeVerifiedRead } from './verificationRecovery';

type Check = {
  currentSurface: () => AuthSurfaceTicket | null;
  readSessionRuntimeSnapshot: (source: 'nodeseek') => SessionRuntimeSnapshot;
  checkNodeSeekAccount: (
    isCurrent: () => boolean,
    recoveringRead: boolean
  ) => Promise<Pick<AccountReconcileResult, 'status'>>;
  close: (reason: 'cancel' | 'success') => void;
  requireVerification: (message: string) => void;
  notify: (message: string) => void;
};

type Attempt = {
  surfaceGeneration: number;
  identityKey: string;
  sessionEpoch: number;
  resume?: AbortController;
};

export function useNodeSeekRecoveryIntent() {
  const state = useRef<{ read?: ReadRecovery; attempt?: Attempt }>({}).current;
  const [, publish] = useReducer((version: number) => version + 1, 0);

  const interrupt = useLatestCallback((attempt: Attempt | undefined = state.attempt) => {
    if (!attempt || state.attempt !== attempt) return;
    state.attempt = undefined;
    attempt.resume?.abort();
    publish();
  });
  const clear = useLatestCallback((canceled: boolean) => {
    interrupt();
    const read = state.read;
    if (!read) return;
    state.read = undefined;
    if (canceled) read.cancel?.();
    publish();
  });
  useEffect(() => () => clear(true), [clear]);

  const request = useLatestCallback((read: ReadRecovery, allowed: boolean) => {
    if (read === state.read) return 'duplicate' as const;
    if (!allowed || state.read || !read.isCurrent()) return 'rejected' as const;
    state.read = read;
    publish();
    return 'accepted' as const;
  });

  const check = useLatestCallback(
    async ({
      currentSurface,
      readSessionRuntimeSnapshot,
      checkNodeSeekAccount,
      close,
      requireVerification,
      notify
    }: Check) => {
      const surface = currentSurface();
      if (!surface || state.attempt) return false;
      const { identityKey, sessionEpoch } = readSessionRuntimeSnapshot('nodeseek');
      const attempt: Attempt = { surfaceGeneration: surface.generation, identityKey, sessionEpoch };
      const { read } = state;
      state.attempt = attempt;
      publish();
      const current = () =>
        state.attempt === attempt && currentSurface()?.generation === surface.generation && read === state.read;

      try {
        const { status } = await checkNodeSeekAccount(current, !!read);
        if (!current()) return false;
        const sameAccount = () => isSameSessionScope(attempt, readSessionRuntimeSnapshot('nodeseek'));
        const next = nodeSeekAfterCheck(status, read ?? null, sameAccount());
        if (next === 'wait') return false;
        if (next === 'cancel') {
          close('cancel');
          return false;
        }
        if (next === 'resume' && read) {
          attempt.resume = new AbortController();
          const result = await resumeVerifiedRead({ site: 'nodeseek', read }, attempt.resume.signal);
          if (!current()) return false;
          if (!sameAccount() || result === 'stale') {
            close('cancel');
            return false;
          }
          if (result === 'verification-required') {
            requireVerification('NodeSeek 验证仍未生效，请继续验证后再次检测。');
            return false;
          }
          if (result === 'failed') {
            notify('NodeSeek 原页面恢复失败，请返回原页面重试。');
            close('cancel');
            return false;
          }
        }
        close('success');
        return true;
      } catch (error) {
        if (current()) {
          notify('NodeSeek 原页面恢复失败：' + errorMessage(error));
          close('cancel');
        }
        return false;
      } finally {
        interrupt(attempt);
      }
    }
  );

  const resumeScope = useLatestCallback(() => (state.attempt?.resume ? state.attempt : undefined));
  return { checking: !!state.attempt, pending: !!state.read, request, check, resumeScope, interrupt, clear };
}
