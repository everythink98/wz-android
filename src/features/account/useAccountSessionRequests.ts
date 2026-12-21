import { useCallback, useEffect, useRef } from 'react';
import { DeviceEventEmitter } from 'react-native';
import { CancelledError } from '@tanstack/react-query';
import { setLinuxDoMediaRecheck } from '@/platform/network/managedCookies';
import type { ScopedSiteSessionEvent, SessionSite } from '@/domain/session/siteSessionState';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import {
  type createAuthSurfaceRegistry,
  hasAuthSurfaceBarrierForSource,
  hasOpenAuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import {
  assertWritableSessionReconciled,
  ensureWritableSessionTicket,
  validateWritableSessionTicket,
  type SessionRuntimeSnapshot,
  type WritableSessionTicket
} from '@/domain/session/writableSessionGate';
import { getCachedAccountSnapshot } from './accountSessionSnapshot';
import type { useAccountReconciliation } from './useAccountReconciliation';

let mediaRecheckSequence = 0;

function canRecheckReadSession(snapshot: SessionRuntimeSnapshot, epoch: number) {
  return snapshot.sessionEpoch === epoch && snapshot.sourceEnabled === true && !snapshot.sessionTransitionPending;
}

export function useAccountSessionRequests({
  readSessionRuntimeSnapshot,
  reconcileAccountStatus,
  registry,
  notify,
  handleSiteSessionEvent
}: {
  readSessionRuntimeSnapshot: (source: SessionSite) => SessionRuntimeSnapshot;
  reconcileAccountStatus: ReturnType<typeof useAccountReconciliation>['reconcileAccountStatus'];
  registry: ReturnType<typeof createAuthSurfaceRegistry>;
  notify: (message: string) => void;
  handleSiteSessionEvent: (event: ScopedSiteSessionEvent) => void;
}) {
  const linuxDoReadRecheck = useRef<{
    epoch: number;
    identityKey: string | undefined;
    finished: ReturnType<typeof Promise.withResolvers<void>>;
  } | null>(null);
  const pendingLinuxDoReadRecheck = useCallback((epoch: number, identityKey: string | undefined) => {
    const pending = linuxDoReadRecheck.current;
    return pending?.epoch === epoch && pending.identityKey === identityKey ? pending.finished.promise : undefined;
  }, []);
  const requestAccountRecheck = useCallback<RequestAccountRecheck>(
    async (source, requestSessionEpoch, parentTraceId) => {
      const current = readSessionRuntimeSnapshot(source);
      if (
        (source !== 'linuxdo' && source !== 'nodeseek') ||
        !current.authenticated ||
        !canRecheckReadSession(current, requestSessionEpoch) ||
        (current.identityTrust !== 'confirmed' && !getCachedAccountSnapshot(source)?.logoutPending)
      )
        return false;
      const stillOwnsReadSession = () => {
        const snapshot = readSessionRuntimeSnapshot(source);
        return canRecheckReadSession(snapshot, requestSessionEpoch) && snapshot.identityKey === current.identityKey;
      };
      try {
        const result = await reconcileAccountStatus(source, {
          parentTraceId,
          ...(source === 'linuxdo'
            ? {
                prepareReadRecheck: () => {
                  if (!stillOwnsReadSession()) throw new CancelledError();
                  const owner = requestSessionEpoch + ':' + ++mediaRecheckSequence;
                  const finished = Promise.withResolvers<void>();
                  const recheck = { epoch: requestSessionEpoch, identityKey: current.identityKey, finished };
                  linuxDoReadRecheck.current = recheck;
                  return {
                    ready: setLinuxDoMediaRecheck(owner, true),
                    release: async () => {
                      await setLinuxDoMediaRecheck(owner, false).catch(() => undefined);
                      if (linuxDoReadRecheck.current === recheck) linuxDoReadRecheck.current = null;
                      finished.resolve();
                    }
                  };
                }
              }
            : {})
        });
        return result.status === 'same' && stillOwnsReadSession();
      } catch {
        notify(`${sourceCatalog[source].label} 登录状态暂时无法确认，请稍后重试账号核对`);
        return false;
      }
    },
    [reconcileAccountStatus, notify, readSessionRuntimeSnapshot]
  );

  const handleSessionExpired = useCallback(
    (source: SessionSite, requestSessionEpoch: number) => {
      if (source === 'linuxdo') {
        void requestAccountRecheck(source, requestSessionEpoch);
        return;
      }
      const current = readSessionRuntimeSnapshot(source);
      if (
        !current.authenticated ||
        current.identityTrust !== 'confirmed' ||
        !canRecheckReadSession(current, requestSessionEpoch)
      )
        return;
      handleSiteSessionEvent({ site: source, type: 'login-expired', message: '登录状态已失效' });
    },
    [handleSiteSessionEvent, readSessionRuntimeSnapshot, requestAccountRecheck]
  );
  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener('linuxDoLoginCookieDeleted', () => {
      void requestAccountRecheck('linuxdo', readSessionRuntimeSnapshot('linuxdo').sessionEpoch);
    });
    return () => subscription.remove();
  }, [readSessionRuntimeSnapshot, requestAccountRecheck]);
  const linuxDoReadingSnapshot = useCallback(() => {
    const snapshot = readSessionRuntimeSnapshot('linuxdo');
    return {
      ...snapshot,
      readRecheckPending: Boolean(pendingLinuxDoReadRecheck(snapshot.sessionEpoch, snapshot.identityKey))
    };
  }, [pendingLinuxDoReadRecheck, readSessionRuntimeSnapshot]);
  const linuxDoReadingExpired = useCallback(
    (epoch: number) => handleSessionExpired('linuxdo', epoch),
    [handleSessionExpired]
  );
  const ensureWritableSession = useCallback(
    async (source: SessionSite) => {
      if (hasAuthSurfaceBarrierForSource(registry, source) && !hasOpenAuthSurfaceTicket(registry, source)) {
        assertWritableSessionReconciled(await reconcileAccountStatus(source));
      }
      return ensureWritableSessionTicket(
        () => readSessionRuntimeSnapshot(source),
        () => reconcileAccountStatus(source)
      );
    },
    [readSessionRuntimeSnapshot, reconcileAccountStatus, registry]
  );
  const isWritableSessionTicketCurrent = useCallback(
    (ticket: WritableSessionTicket) => validateWritableSessionTicket(ticket, readSessionRuntimeSnapshot(ticket.source)),
    [readSessionRuntimeSnapshot]
  );

  return {
    handleSessionExpired,
    requestAccountRecheck,
    pendingLinuxDoReadRecheck,
    linuxDoReadingSnapshot,
    linuxDoReadingExpired,
    ensureWritableSession,
    isWritableSessionTicketCurrent
  };
}
