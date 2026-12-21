import { useCallback, useEffect, useState } from 'react';
import { CancelledError, isCancelledError } from '@tanstack/react-query';
import { saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { errorMessage } from '@/platform/network/errors';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { accountSessionAccess, accountSessionIdentityKey, type SessionSite } from '@/domain/session/siteSessionState';
import {
  claimAuthSurfaceReconciliation,
  trackAuthReconciliation,
  hasOpenAuthDocument,
  hasOpenAuthSurfaceTicket,
  type AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { AccountSessionScope } from './useAccountSessionAccess';
import type { useAuthSurfacePreparation } from './useAuthSurfacePreparation';
import type { useLinuxDoCookieBarrier } from './useLinuxDoCookieBarrier';
import type { useAccountStatusController } from './useAccountStatusController';
import type { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';
import type { useSessionController } from './useSessionController';
import { readAccountSessionSnapshot, getCachedAccountSnapshot } from './accountSessionSnapshot';

type Status = ReturnType<typeof useAccountStatusController>;
type Session = ReturnType<typeof useSessionController>;
type ReconcileAccountStatusOptions = Omit<
  NonNullable<Parameters<Status['probeAccountStatus']>[1]>,
  'clearPendingLogout'
> & {
  openHandoff?:
    { kind: 'verification' } | { kind: 'custom-login'; accept: (result: AccountReconcileResult) => boolean };
  afterClose?: AuthSurfaceTicket;
  onlyTickets?: readonly AuthSurfaceTicket[];
  untouchedLogin?: boolean;
};

export function isVerificationRequiredResult(result: AccountReconcileResult) {
  return result.status === 'unknown' && result.errorInfo.kind === 'verification-required';
}

export function unknownReconcileResult(source: SessionSite, error: unknown): AccountReconcileResult {
  return {
    status: 'unknown',
    error: errorMessage(error),
    errorInfo: sourceErrorFromUnknown(source, error)
  };
}

export function useAccountReconciliation({
  scope: {
    getVisibleContentSources,
    enabledSessionSources,
    isLoggingOut,
    registry,
    isSourceIdentityReady,
    forumSessionEpochsRef
  },
  session: { cancelLinuxDoBrowserHandoff, clearManagedLoginState },
  status,
  preparation: { releaseAuthSurfaceTickets, showUnresolvedHandoff },
  cookieBarrier: { handoffLinuxDoCookies, hasOpenLinuxDoSurface },
  getActiveLogin,
  linuxDoCookies,
  authSurfaceLifetimeRef,
  awaitLoginUnmount,
  initialAuthDeepLinkSettled,
  appActive,
  authSurfaceRevision
}: {
  scope: AccountSessionScope;
  session: Pick<Session, 'cancelLinuxDoBrowserHandoff' | 'clearManagedLoginState'>;
  status: Pick<Status, 'probeAccountStatus' | 'settleAccountSessionHandoff' | 'hydrated' | 'interruptedSources'>;
  preparation: Pick<
    ReturnType<typeof useAuthSurfacePreparation>,
    'releaseAuthSurfaceTickets' | 'showUnresolvedHandoff'
  >;
  cookieBarrier: Pick<ReturnType<typeof useLinuxDoCookieBarrier>, 'handoffLinuxDoCookies' | 'hasOpenLinuxDoSurface'>;
  getActiveLogin: () => SessionSite | null;
  linuxDoCookies: Pick<
    ReturnType<typeof createLinuxDoCookieHandoff>,
    'barrierGeneration' | 'hasUnconfirmedRelease' | 'settlePreparation' | 'invalidateBarrier' | 'retryRelease'
  >;
  authSurfaceLifetimeRef: { readonly current: AbortController };
  awaitLoginUnmount: (source: 'nodeseek' | 'yaohuo') => Promise<void>;
  initialAuthDeepLinkSettled: boolean;
  appActive: boolean;
  authSurfaceRevision: number;
}) {
  const probeAccountStatus = useLatestCallback(status.probeAccountStatus);
  const settleAccountSessionHandoff = status.settleAccountSessionHandoff;
  const runAccountReconciliation = async (
    source: SessionSite,
    {
      openHandoff: completion,
      afterClose,
      onlyTickets,
      untouchedLogin,
      ...probeOptions
    }: ReconcileAccountStatusOptions = {}
  ): Promise<AccountReconcileResult> => {
    if (afterClose) {
      // Reserve the handoff immediately but let a replacement document claim it in this turn.
      await Promise.resolve();
      const { surface, generation } = afterClose;
      if (registry.active[surface]?.generation !== generation || hasOpenAuthDocument(registry, source))
        return { status: 'stale' };
    }
    if (!getVisibleContentSources().includes(source)) return { status: 'stale' };
    if (isLoggingOut(source) || registry.active['site-verification']?.source === source) return { status: 'stale' };
    if (readAccountSessionSnapshot(source).restoreFailed || !isSourceIdentityReady(source) || !status.hydrated) {
      return unknownReconcileResult(source, new Error('本地登录身份尚未就绪，请稍后重试'));
    }
    const acceptLogin = completion?.kind === 'custom-login' ? completion.accept : undefined;
    const ownsOpenHandoff = () => (completion?.kind === 'custom-login') === (getActiveLogin() === source);
    const claim = claimAuthSurfaceReconciliation(registry, source, {
      onlyTickets,
      untouchedLogin,
      open:
        completion && ownsOpenHandoff()
          ? { surface: acceptLogin ? `${source}-login` : undefined, generation: probeOptions.surfaceGeneration }
          : undefined
    });
    const {
      tickets,
      openHandoff,
      preparation,
      untouchedTicket,
      needsLinuxDoHandoff: needsHandoff,
      unmountLogin,
      canComplete: canCompleteHandoff
    } = claim;
    if (acceptLogin && !openHandoff) return { status: 'stale' };
    let cookieGeneration = linuxDoCookies.barrierGeneration;
    const owner = authSurfaceLifetimeRef.current.signal;
    const ownsSession = () =>
      !owner.aborted && getVisibleContentSources().includes(source) && (!openHandoff || ownsOpenHandoff());
    const isCurrent = () => ownsSession() && claim.isCurrent();
    const ownsDocuments = () =>
      ownsSession() &&
      !isLoggingOut(source) &&
      claim.ownsDocuments() &&
      (source !== 'linuxdo' || linuxDoCookies.barrierGeneration === cookieGeneration);
    const handoffClaimedCookies = () => {
      if (!ownsDocuments()) throw new CancelledError();
      return handoffLinuxDoCookies();
    };
    const canRetryCookieRelease = () =>
      source === 'linuxdo' &&
      isCurrent() &&
      linuxDoCookies.barrierGeneration === cookieGeneration &&
      !hasOpenLinuxDoSurface();
    const retryCookieRelease =
      !needsHandoff && canRetryCookieRelease() && linuxDoCookies.hasUnconfirmedRelease(cookieGeneration);
    let result: AccountReconcileResult;
    try {
      if (!isCurrent()) return { status: 'stale' };
      if (untouchedTicket && needsHandoff) {
        await linuxDoCookies.settlePreparation();
        await handoffClaimedCookies();
      }
      if (!isCurrent()) return { status: 'stale' };
      const snapshot = untouchedTicket ? getCachedAccountSnapshot(source) : undefined;
      const access = snapshot && accountSessionAccess(snapshot);
      if (
        snapshot &&
        access &&
        access.identityTrust !== 'unknown' &&
        access.identityKey === untouchedTicket?.identityKey &&
        forumSessionEpochsRef.current[source] === untouchedTicket.sessionEpoch &&
        canCompleteHandoff()
      ) {
        result = { status: access.authenticated ? 'same' : 'anonymous', session: snapshot };
      } else
        result = await probeAccountStatus(source, {
          ...probeOptions,
          clearPendingLogout: async (ownsProbe) => {
            const current = () => ownsProbe() && isCurrent() && !openHandoff && canCompleteHandoff();
            if (!current()) return false;
            if (source === 'linuxdo') {
              cancelLinuxDoBrowserHandoff();
              linuxDoCookies.invalidateBarrier();
              cookieGeneration = linuxDoCookies.barrierGeneration;
            }
            const clearingGeneration = linuxDoCookies.barrierGeneration;
            try {
              return await clearManagedLoginState(source, current);
            } finally {
              if (
                source === 'linuxdo' &&
                clearingGeneration === linuxDoCookies.barrierGeneration &&
                isCurrent() &&
                canCompleteHandoff() &&
                !hasOpenLinuxDoSurface()
              )
                await handoffLinuxDoCookies();
            }
          },
          ...(needsHandoff || unmountLogin || retryCookieRelease
            ? {
                beforeProbe: async () => {
                  if (needsHandoff) await handoffClaimedCookies();
                  else if (unmountLogin) await awaitLoginUnmount(unmountLogin);
                  else {
                    if (!canRetryCookieRelease()) throw new CancelledError();
                    await linuxDoCookies.retryRelease(cookieGeneration).catch((error: unknown) => {
                      if (!canRetryCookieRelease()) throw new CancelledError();
                      throw error;
                    });
                    if (!canRetryCookieRelease()) throw new CancelledError();
                    await probeOptions.beforeProbe?.();
                  }
                  if (!isCurrent()) throw new CancelledError();
                }
              }
            : {})
        });
      if (!('session' in result)) return isCurrent() ? result : { status: 'stale' };
      if (needsHandoff) await handoffClaimedCookies();
      if (!isCurrent()) return { status: 'stale' };
    } catch (error) {
      return isCancelledError(error) || !isCurrent() ? { status: 'stale' } : unknownReconcileResult(source, error);
    }
    if (acceptLogin && !acceptLogin(result)) return result;
    const snapshot = getCachedAccountSnapshot(source);
    if (
      acceptLogin &&
      (!canCompleteHandoff() ||
        !snapshot ||
        accountSessionIdentityKey(snapshot) !== accountSessionIdentityKey(result.session))
    ) {
      return { status: 'stale' };
    }
    if (
      canCompleteHandoff() &&
      !(result.status === 'anonymous' && probeOptions.publishAnonymous === false) &&
      (preparation?.pending || snapshot?.handoffPending)
    ) {
      const ownsHandoff = () => ownsDocuments() && canCompleteHandoff() && (!acceptLogin || acceptLogin(result));
      const ownsSnapshot = () => ownsHandoff() && getCachedAccountSnapshot(source) === snapshot;
      // A replacement surface needs its own marker once this save can clear the current one.
      preparation?.settling();
      const persisted = snapshot && (await saveAccountSessionSnapshot(snapshot, ownsSnapshot).catch(() => false));
      if (!ownsHandoff()) return { status: 'stale' };
      const committed = getCachedAccountSnapshot(source);
      const alreadyCommitted =
        !!snapshot &&
        !!committed &&
        !committed.handoffPending &&
        !preparation?.pending &&
        accountSessionAccess(snapshot).identityKey === accountSessionAccess(committed).identityKey;
      if (committed !== snapshot && !alreadyCommitted) return { status: 'stale' };
      if (!persisted && !alreadyCommitted) {
        const error = new Error('登录会话交接未能保存，请刷新账号页面重试');
        settleAccountSessionHandoff(source, error.message);
        return {
          status: 'unknown',
          error: error.message,
          errorInfo: { ...sourceErrorFromUnknown(source, error), reason: 'account_handoff_storage' }
        };
      }
      if (!alreadyCommitted) {
        if (preparation) preparation.persisted();
        settleAccountSessionHandoff(source);
      }
    }
    if (tickets.length && !ownsDocuments()) return { status: 'stale' };
    releaseAuthSurfaceTickets(tickets);
    return result;
  };
  const reconcileAccountStatus = useLatestCallback(
    (source: SessionSite, options?: ReconcileAccountStatusOptions): Promise<AccountReconcileResult> =>
      trackAuthReconciliation(registry, source, runAccountReconciliation(source, options), showUnresolvedHandoff)
  );
  const reconcileAuthSurfaceAccountStatus = useCallback(
    (
      source: SessionSite,
      options: {
        surfaceGeneration?: number;
        publishAnonymous?: boolean;
        yaohuoIdentityOnly?: boolean;
      } = {}
    ) =>
      reconcileAccountStatus(source, {
        publishAnonymous: false,
        openHandoff: source === 'linuxdo' ? { kind: 'verification' } : undefined,
        ...options
      }),
    [reconcileAccountStatus]
  );
  const [handledInterruptedSources] = useState(() => new Set<SessionSite>());
  useEffect(() => {
    if (!status.hydrated || !initialAuthDeepLinkSettled) return;
    for (const source of status.interruptedSources) {
      if (!enabledSessionSources.includes(source)) {
        // Re-enabling a source leaves its handoff pending for explicit confirmation.
        handledInterruptedSources.add(source);
        continue;
      }
      if (!appActive || !isSourceIdentityReady(source) || handledInterruptedSources.has(source)) continue;
      const snapshot = getCachedAccountSnapshot(source);
      if (!(snapshot?.handoffPending || snapshot?.logoutPending) || hasOpenAuthSurfaceTicket(registry, source))
        continue;
      handledInterruptedSources.add(source);
      void reconcileAccountStatus(source, { yaohuoIdentityOnly: !!snapshot.logoutPending });
    }
  }, [
    appActive,
    authSurfaceRevision,
    enabledSessionSources,
    registry,
    handledInterruptedSources,
    initialAuthDeepLinkSettled,
    isSourceIdentityReady,
    reconcileAccountStatus,
    status.hydrated,
    status.interruptedSources
  ]);
  const reconcileForRead = useCallback(
    (source: SessionSite) => reconcileAccountStatus(source),
    [reconcileAccountStatus]
  );
  const reconcileCustomLogin = useCallback(
    (site: SessionSite, accept: (result: AccountReconcileResult) => boolean) =>
      reconcileAccountStatus(site, {
        openHandoff: { kind: 'custom-login', accept },
        publishAnonymous: false,
        yaohuoIdentityOnly: site === 'yaohuo',
        foreground: true
      }),
    [reconcileAccountStatus]
  );
  // An in-flight logout holds the normal handoff gate. Probe without publishing anonymous until cleanup succeeds.
  const probeAfterLogout = useCallback(
    (site: SessionSite) =>
      probeAccountStatus(site, { publishAnonymous: false, foreground: true, yaohuoIdentityOnly: true }),
    [probeAccountStatus]
  );
  return {
    reconcileAccountStatus,
    reconcileForRead,
    reconcileAuthSurfaceAccountStatus,
    reconcileCustomLogin,
    probeAfterLogout
  };
}
