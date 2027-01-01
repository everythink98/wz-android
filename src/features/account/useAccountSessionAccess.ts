import type { ForumReadSession } from '@/domain/forum/readPlan';
import {
  accountCheck,
  accountSessionAccess,
  notificationCandidateCurrent,
  type SessionSite
} from '@/domain/session/siteSessionState';
import {
  allowsForegroundReadDuringHandoff,
  hasAuthSurfaceBarrierForSource,
  type createAuthSurfaceRegistry
} from '@/domain/session/authSurfaceCoordinator';
import type { NotificationSessionAccess } from '@/domain/session/sessionContracts';
import { isConfirmedWritableSnapshot, type SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { ReadAccountSnapshot } from './accountSessionSnapshot';
import type { useNodeSeekRecoveryIntent } from './useNodeSeekRecoveryIntent';

export type AccountSessionScope = {
  readAccountSessionSnapshot: ReadAccountSnapshot;
  isSourceEnabled: (source: SessionSite) => boolean;
  enabledSessionSources: readonly SessionSite[];
  isLoggingOut: (source: SessionSite) => boolean;
  registry: ReturnType<typeof createAuthSurfaceRegistry>;
  isSourceIdentityReady: (source: SessionSite) => boolean;
  isSourceIdentityFailed: (source: SessionSite) => boolean;
  isSiteReady: (source: SessionSite) => boolean;
  readSessionEpoch: (source: SessionSite) => number;
};
type Inputs = {
  scope: AccountSessionScope;
  verificationAppActiveRef: { readonly current: boolean };
  nodeSeekRecoveryResumeScope: ReturnType<typeof useNodeSeekRecoveryIntent>['resumeScope'];
};

export function useAccountSessionAccess({ scope, verificationAppActiveRef, nodeSeekRecoveryResumeScope }: Inputs) {
  function session(
    source: SessionSite,
    sourceEnabled: boolean,
    record = scope.readAccountSessionSnapshot(source)
  ): SessionRuntimeSnapshot {
    const identityReady = scope.isSourceIdentityReady(source);
    const { authenticated, identityKey, identityTrust } = accountSessionAccess(record);
    return {
      source,
      sourceEnabled,
      identityKey,
      identityTrust: identityReady ? identityTrust : 'unknown',
      authenticated: identityReady && authenticated,
      sessionEpoch: scope.readSessionEpoch(source),
      sessionTransitionPending: !!(
        record.handoffPending ||
        record.logoutPending ||
        record.restoreFailed ||
        scope.isLoggingOut(source) ||
        hasAuthSurfaceBarrierForSource(scope.registry, source)
      )
    };
  }
  const sessionForRender = (site: SessionSite) => session(site, scope.enabledSessionSources.includes(site));
  const readSessionRuntimeSnapshot = useLatestCallback((site: SessionSite) =>
    session(site, scope.isSourceEnabled(site))
  );
  const getLinuxDoRecoveryScope = useLatestCallback(() => {
    const record = scope.readAccountSessionSnapshot('linuxdo');
    const current = session('linuxdo', scope.isSourceEnabled('linuxdo'), record);
    // A handoff may withhold access to an unchanged account while its marker is being saved.
    return record.handoffPending === true ? { ...current, identityTrust: record.identityTrust } : current;
  });
  const readForegroundSessionSnapshot = useLatestCallback((site: SessionSite): ForumReadSession => {
    const record = scope.readAccountSessionSnapshot(site);
    const now = session(site, scope.isSourceEnabled(site), record);
    if (site === 'yaohuo' && now.identityTrust === 'unknown') {
      if (record.restoreFailed || scope.isSourceIdentityFailed(site))
        return { ...now, identityBlock: 'identity-unavailable' };
      if (!scope.isSiteReady(site) || record.isVerifying || accountCheck(record).action === 'initial')
        return { ...now, identityBlock: 'identity-pending' };
      if (
        record.handoffPending === 'choice' ||
        (!now.sessionTransitionPending && !now.authenticated && !record.lastError)
      )
        return { ...now, identityBlock: 'login-required' };
    }
    return allowsForegroundReadDuringHandoff(
      scope.registry,
      now,
      verificationAppActiveRef.current,
      nodeSeekRecoveryResumeScope()
    )
      ? { ...now, foregroundReadDuringHandoff: true }
      : now;
  });
  const notificationSessionMatches = useLatestCallback(
    (site: SessionSite, identityKey: string, purpose: NotificationSessionAccess) => {
      if (purpose === 'background-registration') {
        const record = scope.readAccountSessionSnapshot(site);
        return (
          scope.isSourceIdentityReady(site) &&
          notificationCandidateCurrent(record, identityKey) &&
          !session(site, scope.isSourceEnabled(site), record).sessionTransitionPending
        );
      }
      const now = readForegroundSessionSnapshot(site);
      if (!now.sourceEnabled || now.identityKey !== identityKey) return false;
      return (
        isConfirmedWritableSnapshot(now) ||
        (purpose === 'foreground-read' &&
          now.foregroundReadDuringHandoff === true &&
          now.authenticated &&
          now.identityTrust === 'confirmed')
      );
    }
  );
  return {
    sessionForRender,
    readSessionRuntimeSnapshot,
    getLinuxDoRecoveryScope,
    readForegroundSessionSnapshot,
    notificationSessionMatches
  };
}
