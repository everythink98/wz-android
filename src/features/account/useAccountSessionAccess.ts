import type { Source } from '@/domain/forum/sourceCatalog';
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
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { ReadAccountSnapshot } from './accountSessionSnapshot';
import type { useNodeSeekRecoveryIntent } from './useNodeSeekRecoveryIntent';

export type AccountSessionScope = {
  readAccountSessionSnapshot: ReadAccountSnapshot;
  getVisibleContentSources: () => readonly Source[];
  enabledSessionSources: readonly SessionSite[];
  isLoggingOut: (source: SessionSite) => boolean;
  registry: ReturnType<typeof createAuthSurfaceRegistry>;
  isSourceIdentityReady: (source: SessionSite) => boolean;
  isSiteRestoreFailed: (source: SessionSite) => boolean;
  isSiteReady: (source: SessionSite) => boolean;
  forumSessionEpochsRef: { readonly current: ForumSessionEpochs };
};
type Inputs = {
  scope: AccountSessionScope;
  verificationAppActiveRef: { readonly current: boolean };
  nodeSeekRecoveryResumeScope: ReturnType<typeof useNodeSeekRecoveryIntent>['resumeScope'];
};

export function useAccountSessionAccess({ scope, verificationAppActiveRef, nodeSeekRecoveryResumeScope }: Inputs) {
  function session(source: SessionSite, sourceEnabled: boolean): SessionRuntimeSnapshot {
    const record = scope.readAccountSessionSnapshot(source);
    const identityReady = scope.isSourceIdentityReady(source);
    const { authenticated, identityKey, identityTrust } = accountSessionAccess(record);
    return {
      source,
      sourceEnabled,
      identityKey,
      identityTrust: identityReady ? identityTrust : 'unknown',
      authenticated: identityReady && authenticated,
      sessionEpoch: scope.forumSessionEpochsRef.current[source],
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
    session(site, scope.getVisibleContentSources().includes(site))
  );
  const getLinuxDoRecoveryScope = useLatestCallback(() => {
    const current = readSessionRuntimeSnapshot('linuxdo');
    const record = scope.readAccountSessionSnapshot('linuxdo');
    // A handoff may withhold access to an unchanged account while its marker is being saved.
    return record.handoffPending ? { ...current, identityTrust: record.identityTrust } : current;
  });
  const readForegroundSessionSnapshot = useLatestCallback((site: SessionSite): ForumReadSession => {
    const now = readSessionRuntimeSnapshot(site);
    if (site === 'yaohuo' && now.identityTrust === 'unknown') {
      const record = scope.readAccountSessionSnapshot(site);
      if (scope.isSiteRestoreFailed(site)) return { ...now, identityBlock: 'identity-unavailable' };
      if (!scope.isSiteReady(site) || record.isVerifying || accountCheck(record).action === 'initial')
        return { ...now, identityBlock: 'identity-pending' };
      if (!now.sessionTransitionPending && !now.authenticated && !record.lastError)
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
      const now = readForegroundSessionSnapshot(site);
      if (purpose === 'background-registration')
        return (
          scope.isSourceIdentityReady(site) &&
          !now.sessionTransitionPending &&
          notificationCandidateCurrent(scope.readAccountSessionSnapshot(site), identityKey)
        );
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
