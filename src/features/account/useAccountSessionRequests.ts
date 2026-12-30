import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { DeviceEventEmitter } from 'react-native';
import { CancelledError } from '@tanstack/react-query';
import { setLinuxDoMediaRecheck } from '@/platform/network/managedCookies';
import type { ScopedSiteSessionEvent, SessionSite } from '@/domain/session/siteSessionState';
import { createListenerSet } from '@/domain/shared/listenerSet';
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
import type { useAccountReconciliation } from './useAccountReconciliation';

let mediaRecheckSequence = 0;

function canRecheckReadSession(snapshot: SessionRuntimeSnapshot, epoch: number) {
  return snapshot.sessionEpoch === epoch && snapshot.sourceEnabled === true && !snapshot.sessionTransitionPending;
}

function createLinuxDoReadRechecks() {
  type Recheck = { epoch: number; identityKey: string | undefined; finished: Promise<void> };
  let current: Recheck | null = null;
  const listeners = createListenerSet();
  function publish(next: Recheck | null) {
    current = next;
    listeners.notify();
  }
  return {
    subscribe: listeners.subscribe,
    getSnapshot: () => current,
    pending(epoch: number, identityKey: string | undefined) {
      return current?.epoch === epoch && current.identityKey === identityKey ? current.finished : undefined;
    },
    prepare(epoch: number, identityKey: string | undefined) {
      const owner = epoch + ':' + ++mediaRecheckSequence;
      const finished = Promise.withResolvers<void>();
      const recheck = { epoch, identityKey, finished: finished.promise };
      publish(recheck);
      return {
        ready: setLinuxDoMediaRecheck(owner, true),
        release: async () => {
          await setLinuxDoMediaRecheck(owner, false).catch(() => undefined);
          if (current === recheck) publish(null);
          finished.resolve();
        }
      };
    }
  };
}

export function useAccountSessionRequests({
  readSessionRuntimeSnapshot,
  reconcileAccountStatus,
  registry,
  handleSiteSessionEvent
}: {
  readSessionRuntimeSnapshot: (source: SessionSite) => SessionRuntimeSnapshot;
  reconcileAccountStatus: ReturnType<typeof useAccountReconciliation>['reconcileAccountStatus'];
  registry: ReturnType<typeof createAuthSurfaceRegistry>;
  handleSiteSessionEvent: (event: ScopedSiteSessionEvent) => void;
}) {
  const [readRechecks] = useState(createLinuxDoReadRechecks);
  // The account snapshot can settle before persistence and native media release finish.
  // Wake the reading runtime on those boundaries even if the account identity is unchanged.
  useSyncExternalStore(readRechecks.subscribe, readRechecks.getSnapshot);
  const pendingLinuxDoReadRecheck = readRechecks.pending;
  const requestAccountRecheck = useCallback<RequestAccountRecheck>(
    async (source, requestSessionEpoch, parentTraceId) => {
      const current = readSessionRuntimeSnapshot(source);
      if (
        (source !== 'linuxdo' && source !== 'nodeseek') ||
        !current.authenticated ||
        !canRecheckReadSession(current, requestSessionEpoch) ||
        current.identityTrust !== 'confirmed'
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
                  return readRechecks.prepare(requestSessionEpoch, current.identityKey);
                }
              }
            : {})
        });
        return result.status === 'same' && stillOwnsReadSession();
      } catch {
        return false;
      }
    },
    [reconcileAccountStatus, readSessionRuntimeSnapshot, readRechecks]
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
