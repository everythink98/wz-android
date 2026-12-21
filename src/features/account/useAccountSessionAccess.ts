import { useCallback } from 'react';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { accountSessionAccess, type SessionSite } from '@/domain/session/siteSessionState';
import type { Source } from '@/domain/forum/sourceCatalog';
import {
  allowsForegroundReadDuringHandoff,
  type createAuthSurfaceRegistry,
  hasAuthSurfaceBarrierForSource
} from '@/domain/session/authSurfaceCoordinator';
import type { NotificationSessionAccess } from '@/domain/session/sessionContracts';
import type { ForumReadSession } from '@/domain/forum/readPlan';
import { isConfirmedSession, type SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { useNodeSeekRecoveryIntent } from './useNodeSeekRecoveryIntent';
import { readAccountSessionSnapshot, getCachedAccountSnapshot } from './accountSessionSnapshot';

export type AccountSessionScope = {
  getVisibleContentSources: () => readonly Source[];
  enabledSessionSources: readonly SessionSite[];
  isLoggingOut: (source: SessionSite) => boolean;
  registry: ReturnType<typeof createAuthSurfaceRegistry>;
  isSourceIdentityReady: (source: SessionSite) => boolean;
  forumSessionEpochsRef: { readonly current: ForumSessionEpochs };
};

type SessionAccessInputs = {
  scope: AccountSessionScope;
  verificationAppActiveRef: { readonly current: boolean };
  nodeSeekRecoveryResumeScope: ReturnType<typeof useNodeSeekRecoveryIntent>['resumeScope'];
};

export function useAccountSessionAccess({
  scope: {
    getVisibleContentSources,
    enabledSessionSources,
    isLoggingOut,
    registry,
    isSourceIdentityReady,
    forumSessionEpochsRef
  },
  verificationAppActiveRef,
  nodeSeekRecoveryResumeScope
}: SessionAccessInputs) {
  const readAccount = useCallback(
    (source: SessionSite) => {
      const account = readAccountSessionSnapshot(source);
      return {
        identity: accountSessionAccess(account),
        restored: isSourceIdentityReady(source),
        sessionTransitionPending:
          isLoggingOut(source) || account.handoffPending === true || hasAuthSurfaceBarrierForSource(registry, source)
      };
    },
    [isLoggingOut, isSourceIdentityReady, registry]
  );
  const snapshotFor = useCallback(
    (source: SessionSite, sourceEnabled: boolean): SessionRuntimeSnapshot => {
      const { identity, restored, sessionTransitionPending } = readAccount(source);
      return {
        source,
        authenticated: identity.authenticated,
        sessionTransitionPending: sourceEnabled && sessionTransitionPending,
        identityKey: identity.identityKey,
        identityTrust: restored ? identity.identityTrust : 'unknown',
        sessionEpoch: forumSessionEpochsRef.current[source],
        sourceEnabled
      };
    },
    [forumSessionEpochsRef, readAccount]
  );
  const readSessionRuntimeSnapshot = useCallback(
    (source: SessionSite) => snapshotFor(source, getVisibleContentSources().includes(source)),
    [getVisibleContentSources, snapshotFor]
  );
  // Events follow the last rendered selection, which may still be a settings preview.
  const sessionForRender = (source: SessionSite) => snapshotFor(source, enabledSessionSources.includes(source));
  const canReadDuringHandoff = useCallback(
    (snapshot: SessionRuntimeSnapshot) =>
      allowsForegroundReadDuringHandoff(
        registry,
        snapshot,
        verificationAppActiveRef.current,
        snapshot.source === 'nodeseek' ? nodeSeekRecoveryResumeScope() : undefined
      ),
    [nodeSeekRecoveryResumeScope, verificationAppActiveRef, registry]
  );
  const readForegroundSessionSnapshot = useCallback(
    (source: SessionSite): ForumReadSession => {
      const snapshot = readSessionRuntimeSnapshot(source);
      return canReadDuringHandoff(snapshot) ? { ...snapshot, foregroundReadDuringHandoff: true } : snapshot;
    },
    [canReadDuringHandoff, readSessionRuntimeSnapshot]
  );
  const notificationSessionMatches = useCallback(
    (source: SessionSite, identityKey: string, access: NotificationSessionAccess) => {
      if (access === 'background-registration') {
        // Notifications selects the persisted sources. Only check account identity and handoff here.
        const { identity, restored, sessionTransitionPending } = readAccount(source);
        return (
          restored && identity.hasConfirmedAccount && identity.identityKey === identityKey && !sessionTransitionPending
        );
      }
      const snapshot = readSessionRuntimeSnapshot(source);
      return (
        isConfirmedSession(snapshot) &&
        snapshot.identityKey === identityKey &&
        (!snapshot.sessionTransitionPending || (access === 'foreground-read' && canReadDuringHandoff(snapshot)))
      );
    },
    [canReadDuringHandoff, readAccount, readSessionRuntimeSnapshot]
  );
  const getLinuxDoRecoveryScope = useCallback(() => {
    const runtime = readSessionRuntimeSnapshot('linuxdo');
    const surface = registry.active['linuxdo-login'];
    if (surface?.phase !== 'open' || surface.identityKey !== runtime.identityKey) return runtime;
    // Holding private access after a failed write does not retire a retry for the same identity.
    const snapshot = getCachedAccountSnapshot('linuxdo');
    return snapshot?.handoffPending ? { ...runtime, identityTrust: snapshot.identityTrust } : runtime;
  }, [readSessionRuntimeSnapshot, registry]);

  return {
    readSessionRuntimeSnapshot,
    sessionForRender,
    readForegroundSessionSnapshot,
    notificationSessionMatches,
    getLinuxDoRecoveryScope
  };
}
