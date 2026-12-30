import {
  beginAuthSurface,
  canBeginSiteVerification,
  finishAuthSurface,
  hasOpenAuthDocument,
  isAuthTicketOpen,
  type createAuthSurfaceRegistry
} from '@/domain/session/authSurfaceCoordinator';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { isSameSessionScope, type SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';
import type { useAuthSurfacePreparation } from './useAuthSurfacePreparation';

export function beginVerificationDocument(
  source: SessionSite,
  {
    registry,
    requestIsCurrent,
    readSessionRuntimeSnapshot,
    prepareLinuxDoCookieResponseBarrier,
    linuxDoCookies,
    prepareAnonymousBrowser,
    isLoggingOut,
    handoffLinuxDoCookies
  }: {
    registry: ReturnType<typeof createAuthSurfaceRegistry>;
    requestIsCurrent: () => boolean;
    readSessionRuntimeSnapshot: (site: SessionSite) => SessionRuntimeSnapshot;
    prepareLinuxDoCookieResponseBarrier: () => Promise<void>;
    linuxDoCookies: Pick<ReturnType<typeof createLinuxDoCookieHandoff>, 'barrierGeneration'>;
    prepareAnonymousBrowser: ReturnType<typeof useAuthSurfacePreparation>['prepareAnonymousBrowser'];
    isLoggingOut: (source: 'linuxdo') => boolean;
    handoffLinuxDoCookies: () => Promise<void>;
  }
) {
  if (!canBeginSiteVerification(registry, source)) return null;
  const account = readSessionRuntimeSnapshot(source);
  const { identityKey, sessionEpoch } = account;
  const preparation = registry.preparations[source];
  // A read-only challenge reserves the document without persisting a login handoff.
  const ticket = beginAuthSurface(registry, { source, surface: 'site-verification', identityKey, sessionEpoch }, false);
  const barrier = source === 'linuxdo' ? prepareLinuxDoCookieResponseBarrier() : Promise.resolve();
  const generation = linuxDoCookies.barrierGeneration;
  let closing: Promise<void> | undefined;
  const ready = prepareAnonymousBrowser(
    account,
    barrier,
    () => !closing && isAuthTicketOpen(registry, ticket) && requestIsCurrent()
  );
  const close = () =>
    (closing ??= (async () => {
      try {
        await barrier.catch(() => undefined);
        const active = registry.active[ticket.surface];
        if (
          source === 'linuxdo' &&
          active?.generation === ticket.generation &&
          linuxDoCookies.barrierGeneration === generation &&
          !isLoggingOut('linuxdo') &&
          !hasOpenAuthDocument(registry, source, active)
        )
          await handoffLinuxDoCookies();
      } finally {
        if (registry.active[ticket.surface]?.generation === ticket.generation) {
          finishAuthSurface(registry, ticket.surface, 'authoritative-recovery');
        }
      }
    })());
  const isCurrent = () => {
    const active = readSessionRuntimeSnapshot(source);
    return (
      active.sourceEnabled === true &&
      isSameSessionScope(active, account) &&
      registry.preparations[source] === preparation &&
      (source !== 'linuxdo' || linuxDoCookies.barrierGeneration === generation)
    );
  };
  return { ready, close, isCurrent };
}
