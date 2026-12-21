import { useRef } from 'react';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type {
  AuthSurfaceCloseReason,
  AuthSurfaceHandoff,
  AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type { LinuxDoPacketAuthorization, AccountReconcileResult } from '@/domain/session/sessionContracts';
import {
  isConfirmedWritableSnapshot,
  isSameSessionScope,
  type SessionRuntimeSnapshot
} from '@/domain/session/writableSessionGate';
import type { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';

export function useLinuxDoPacketAuthorization({
  readSessionRuntimeSnapshot,
  prepareAuthSurfaceOpen,
  beginAuthSurfaceTicket,
  finishAuthSurfaceTicket,
  prepareLinuxDoCookieResponseBarrier,
  linuxDoCookies
}: {
  readSessionRuntimeSnapshot: (site: 'linuxdo') => SessionRuntimeSnapshot;
  prepareAuthSurfaceOpen: (surface: 'linuxdo-packet') => boolean;
  beginAuthSurfaceTicket: (surface: 'linuxdo-packet', visible: false) => AuthSurfaceTicket;
  finishAuthSurfaceTicket: (
    surface: 'linuxdo-packet',
    reason: AuthSurfaceCloseReason,
    handoff?: AuthSurfaceHandoff
  ) => Promise<AccountReconcileResult> | null;
  prepareLinuxDoCookieResponseBarrier: () => Promise<void>;
  linuxDoCookies: Pick<ReturnType<typeof createLinuxDoCookieHandoff>, 'observeMount'>;
}) {
  const packetAuthorizationRef = useRef<LinuxDoPacketAuthorization | null>(null);
  const beginLinuxDoPacketAuthorization = useLatestCallback(() => {
    const account = readSessionRuntimeSnapshot('linuxdo');
    if (!isConfirmedWritableSnapshot(account)) return null;
    if (!prepareAuthSurfaceOpen('linuxdo-packet')) return null;
    const ticket = beginAuthSurfaceTicket('linuxdo-packet', false);
    const lifetime = new AbortController();
    let reconciliation: Promise<boolean> | undefined;
    const authorization: LinuxDoPacketAuthorization = {
      ready: prepareLinuxDoCookieResponseBarrier(),
      isActive: () => !lifetime.signal.aborted,
      onRevoked(listener) {
        if (lifetime.signal.aborted) listener();
        else lifetime.signal.addEventListener('abort', listener, { once: true });
        return () => lifetime.signal.removeEventListener('abort', listener);
      },
      observeMount(mounted) {
        if (!mounted || !lifetime.signal.aborted) linuxDoCookies.observeMount(ticket, mounted);
      },
      close(reason, handoff) {
        if (reconciliation) return reconciliation;
        if (packetAuthorizationRef.current !== authorization) return Promise.resolve(false);
        packetAuthorizationRef.current = null;
        const result = finishAuthSurfaceTicket('linuxdo-packet', reason, handoff);
        reconciliation = Promise.resolve(result).then((outcome) => {
          const latest = readSessionRuntimeSnapshot('linuxdo');
          return (
            outcome?.status === 'same' &&
            !outcome.partial &&
            isConfirmedWritableSnapshot(latest) &&
            isSameSessionScope(latest, ticket)
          );
        });
        lifetime.abort();
        return reconciliation;
      }
    };
    packetAuthorizationRef.current = authorization;
    return authorization;
  });
  const closeLinuxDoPacket = useLatestCallback((reason: AuthSurfaceCloseReason, handoff?: AuthSurfaceHandoff) => {
    void packetAuthorizationRef.current?.close(reason, handoff);
  });
  return { beginLinuxDoPacketAuthorization, closeLinuxDoPacket };
}
