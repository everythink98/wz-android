import { useCallback, useEffect } from 'react';
import { CancelledError, isCancelledError } from '@tanstack/react-query';
import { saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { errorMessage } from '@/platform/network/errors';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { accountSessionAccess, accountSessionIdentityKey, type SessionSite } from '@/domain/session/siteSessionState';
import {
  accountSurfaceSource,
  advanceAuthSurfaceGeneration,
  finishAuthSurface,
  promoteUnresolvedReconciliations,
  type AuthSurface,
  type AuthSurfaceSnapshot,
  type AuthSurfaceCloseReason,
  claimAuthSurfaceReconciliation,
  trackAuthReconciliation,
  type AuthReconciliationOrigin,
  hasOpenAuthSurfaceTicket,
  type AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { AccountSessionScope } from './useAccountSessionAccess';
import type { useAuthSurfacePreparation } from './useAuthSurfacePreparation';
import type { useLinuxDoCookieBarrier } from './useLinuxDoCookieBarrier';
import type { useAccountStatusController } from './useAccountStatusController';
import type { CustomLoginCheck } from './useCustomLoginController';
import type { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';
import type { useSessionController } from './useSessionController';

type Status = ReturnType<typeof useAccountStatusController>;
type Session = ReturnType<typeof useSessionController>;
type ReconcileAccountStatusOptions = Omit<
  NonNullable<Parameters<Status['probeAccountStatus']>[1]>,
  'clearPendingLogout' | 'beforeProbe'
>;
type ReconciliationOrigin =
  | Exclude<AuthReconciliationOrigin, { kind: 'custom-login' }>
  | { kind: 'custom-login'; accept: CustomLoginCheck['accept'] };

export function isVerificationRequiredResult(result: AccountReconcileResult) {
  return result.status === 'unknown' && result.errorInfo.kind === 'verification-required';
}

function unknownReconcileResult(source: SessionSite, error: unknown): AccountReconcileResult {
  return {
    status: 'unknown',
    error: errorMessage(error),
    errorInfo: sourceErrorFromUnknown(source, error)
  };
}

export function useAccountReconciliation({
  notify,
  scope: {
    readAccountSessionSnapshot,
    getVisibleContentSources,
    enabledSessionSources,
    isLoggingOut,
    registry,
    forumSessionEpochsRef
  },
  session: { cancelLinuxDoBrowserHandoff, clearManagedLoginCredentials },
  status,
  preparation: { releaseAuthSurfaceTickets },
  cookieBarrier: { handoffLinuxDoCookies, hasOpenLinuxDoSurface, notifyLinuxDoHandoffError },
  getActiveLogin,
  linuxDoCookies,
  authSurfaceLifetimeRef,
  awaitLoginUnmount,
  initialAuthDeepLinkSettled,
  appActive,
  surfaces
}: {
  notify: (message: string) => void;
  scope: AccountSessionScope;
  session: Pick<Session, 'cancelLinuxDoBrowserHandoff' | 'clearManagedLoginCredentials'>;
  status: Pick<
    Status,
    | 'beginAccountIdentityCheck'
    | 'applyAccountSessionEvent'
    | 'probeAccountStatus'
    | 'settleAccountSessionHandoff'
    | 'hydrated'
    | 'isSiteReady'
    | 'accountSessionViewModels'
    | 'canResumeInterrupted'
  >;
  preparation: Pick<ReturnType<typeof useAuthSurfacePreparation>, 'releaseAuthSurfaceTickets'>;
  cookieBarrier: Pick<
    ReturnType<typeof useLinuxDoCookieBarrier>,
    'handoffLinuxDoCookies' | 'hasOpenLinuxDoSurface' | 'notifyLinuxDoHandoffError'
  >;
  getActiveLogin: () => SessionSite | null;
  linuxDoCookies: Pick<
    ReturnType<typeof createLinuxDoCookieHandoff>,
    | 'reconcileCompanions'
    | 'barrierGeneration'
    | 'hasUnconfirmedRelease'
    | 'settlePreparation'
    | 'invalidateBarrier'
    | 'retryRelease'
  >;
  authSurfaceLifetimeRef: { readonly current: AbortController };
  awaitLoginUnmount: (source: 'nodeseek' | 'yaohuo') => Promise<void>;
  initialAuthDeepLinkSettled: boolean;
  appActive: boolean;
  surfaces: AuthSurfaceSnapshot;
}) {
  const probeAccountStatus = useLatestCallback(status.probeAccountStatus);
  const settleAccountSessionHandoff = status.settleAccountSessionHandoff;
  const runAccountReconciliation = useLatestCallback(
    async (
      source: SessionSite,
      probeOptions: ReconcileAccountStatusOptions,
      origin?: ReconciliationOrigin
    ): Promise<AccountReconcileResult> => {
      // Reserve the handoff immediately but let a replacement document claim it in this turn.
      if (origin?.kind === 'closed') await Promise.resolve();
      if (!getVisibleContentSources().includes(source)) return { status: 'stale' };
      if (isLoggingOut(source) || registry.active['site-verification']?.source === source) return { status: 'stale' };
      if (!status.isSiteReady(source)) {
        return unknownReconcileResult(source, new Error('本地登录身份尚未就绪，请稍后重试'));
      }
      const acceptLogin = origin?.kind === 'custom-login' ? origin.accept : undefined;
      const ownsOpenHandoff = () => (origin?.kind === 'custom-login') === (getActiveLogin() === source);
      if (acceptLogin && !ownsOpenHandoff()) return { status: 'stale' };
      const claim = claimAuthSurfaceReconciliation(
        registry,
        source,
        origin?.kind === 'verification' && !ownsOpenHandoff() ? undefined : origin
      );
      if (!claim) return { status: 'stale' };
      const {
        tickets,
        openHandoff,
        preparation,
        untouchedTicket,
        needsLinuxDoHandoff: needsHandoff,
        unmountLogin,
        canComplete: canCompleteHandoff
      } = claim;
      let cookieGeneration = linuxDoCookies.barrierGeneration;
      const owner = authSurfaceLifetimeRef.current.signal;
      const ownsSession = () =>
        !owner.aborted &&
        !probeOptions.signal?.aborted &&
        probeOptions.isCurrent?.() !== false &&
        getVisibleContentSources().includes(source) &&
        (!openHandoff || ownsOpenHandoff());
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
        const snapshot = untouchedTicket ? readAccountSessionSnapshot(source) : undefined;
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
            isCurrent,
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
                return await clearManagedLoginCredentials(source, current);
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
      const snapshot = readAccountSessionSnapshot(source);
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
        const ownsSnapshot = () => ownsHandoff() && readAccountSessionSnapshot(source) === snapshot;
        // A replacement surface needs its own marker once this save can clear the current one.
        preparation?.settling();
        const persisted = snapshot && (await saveAccountSessionSnapshot(snapshot, ownsSnapshot).catch(() => false));
        if (!ownsHandoff()) return { status: 'stale' };
        const committed = readAccountSessionSnapshot(source);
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
    }
  );
  const reconcileAccountStatus = useLatestCallback(
    (source: SessionSite, options: ReconcileAccountStatusOptions = {}, origin?: ReconciliationOrigin) =>
      trackAuthReconciliation(registry, source, runAccountReconciliation(source, options, origin))
  );
  const finishAuthSurfaceTicket = useLatestCallback(
    (
      surface: AuthSurface,
      reason: AuthSurfaceCloseReason,
      options?: {
        parentTraceId?: string;
        onVerificationRequired?: (ticket: AuthSurfaceTicket) => boolean;
        untouchedLogin?: boolean;
        recheckPrevious?: true;
      }
    ) => {
      const login = surface === 'linuxdo-login';
      const incomplete = login && reason === 'initialization-incomplete';
      const closed = finishAuthSurface(registry, surface, reason);
      const ticket = closed?.ticket;
      const companions = closed?.companions ?? [];
      if (incomplete && (ticket || companions.length)) {
        status.beginAccountIdentityCheck('linuxdo', advanceAuthSurfaceGeneration(registry));
        status.applyAccountSessionEvent({
          site: 'linuxdo',
          type: 'check-failed',
          message: '网站登录初始化尚未完成，请重新打开登录页后检测登录。'
        });
      }
      if (ticket && closed.shouldReconcile) {
        const reconciliation = reconcileAccountStatus(
          ticket.source,
          {
            surfaceGeneration: ticket.generation,
            ...(options?.recheckPrevious && { previousLinuxDoAccount: ticket.identityKey })
          },
          { kind: 'closed', ticket, untouchedLogin: options?.untouchedLogin }
        ).catch((error): AccountReconcileResult =>
          isCancelledError(error) ? { status: 'stale' } : unknownReconcileResult(ticket.source, error)
        );
        void reconciliation.then((result) => {
          if (result.status === 'changed') {
            const username =
              result.session?.currentUser?.displayName || result.session?.currentUser?.username || '新账号';
            notify(`已切换为 ${username}，正在刷新该站数据`);
          } else if (result.status === 'anonymous' && ticket.identityKey !== `${ticket.source}:anonymous`) {
            notify('已退出登录，已切换为匿名模式');
          } else if (result.status === 'unknown') {
            if (result.errorInfo.kind === 'verification-required' && options?.onVerificationRequired?.(ticket)) return;
            notify('登录状态暂时无法确认；写入已暂停，可稍后重试账号核对');
          }
        });
        return reconciliation;
      }

      if (surface === 'site-verification' || accountSurfaceSource(surface) !== 'linuxdo') return null;
      const handoff = closed ? handoffLinuxDoCookies(options?.parentTraceId) : undefined;
      void handoff?.catch(notifyLinuxDoHandoffError);
      if (!login) return null;
      // Reading verification can replace a companion page without opening a login ticket.
      if (!handoff || !companions.length || (!incomplete && !getVisibleContentSources().includes('linuxdo'))) {
        promoteUnresolvedReconciliations(registry, 'linuxdo');
        return null;
      }
      const work = incomplete
        ? handoff.then(() => releaseAuthSurfaceTickets(companions))
        : linuxDoCookies.reconcileCompanions(async () => {
            const result = await runAccountReconciliation(
              'linuxdo',
              {
                surfaceGeneration: Math.max(...companions.map((ticket) => ticket.generation))
              },
              { kind: 'companions', tickets: companions }
            );
            if (result.status === 'unknown') throw new Error(result.error);
            if (result.status === 'stale') throw new CancelledError();
          });
      void trackAuthReconciliation(registry, 'linuxdo', work).catch(() => undefined);
      return null;
    }
  );
  const reconcileAuthSurfaceAccountStatus = useCallback(
    (
      source: SessionSite,
      options: {
        surfaceGeneration?: number;
        publishAnonymous?: boolean;
        yaohuoIdentityOnly?: boolean;
        signal?: AbortSignal;
        isCurrent?(): boolean;
      } = {}
    ) =>
      reconcileAccountStatus(
        source,
        { publishAnonymous: false, ...options },
        source === 'linuxdo' ? { kind: 'verification', generation: options.surfaceGeneration } : undefined
      ),
    [reconcileAccountStatus]
  );
  const { canResumeInterrupted, accountSessionViewModels, hydrated } = status;
  useEffect(() => {
    if (!appActive || !hydrated || !initialAuthDeepLinkSettled) return;
    for (const source of enabledSessionSources) {
      if (!canResumeInterrupted(source) || hasOpenAuthSurfaceTicket(registry, source)) continue;
      void reconcileAccountStatus(source, {
        initialRestore: true,
        yaohuoIdentityOnly: !!accountSessionViewModels[source].logoutPending
      });
    }
  }, [
    appActive,
    surfaces,
    enabledSessionSources,
    registry,
    initialAuthDeepLinkSettled,
    reconcileAccountStatus,
    hydrated,
    canResumeInterrupted,
    accountSessionViewModels
  ]);
  const reconcileCustomLogin = useCallback(
    (site: SessionSite, { isCurrent, accept }: CustomLoginCheck) =>
      reconcileAccountStatus(
        site,
        {
          publishAnonymous: false,
          isCurrent,
          yaohuoIdentityOnly: site === 'yaohuo',
          foreground: true
        },
        { kind: 'custom-login', accept }
      ),
    [reconcileAccountStatus]
  );
  // An in-flight logout holds the normal handoff gate. Probe without publishing anonymous until cleanup succeeds.
  const probeAfterLogout = useCallback(
    (site: SessionSite) =>
      probeAccountStatus(site, { publishAnonymous: false, foreground: true, yaohuoIdentityOnly: true }),
    [probeAccountStatus]
  );
  return {
    finishAuthSurfaceTicket,
    reconcileAccountStatus,
    reconcileAuthSurfaceAccountStatus,
    reconcileCustomLogin,
    probeAfterLogout
  };
}
