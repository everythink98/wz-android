import { useCallback, useEffect, useRef, useState } from 'react';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { cookieNamesFromHeader } from '@/platform/network/cookieHeaderNames';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { buildSiteLogoutScript, type Stage2ResultMessage } from './customLoginScripts';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import { AccountSessionWritePendingError } from '@/platform/storage/accountSessionStore';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import {
  type createAuthSurfaceRegistry,
  hasAuthSurfaceBarrierForSource
} from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import {
  isConfirmedWritableSnapshot,
  isSameSessionScope,
  type SessionRuntimeSnapshot
} from '@/domain/session/writableSessionGate';
import type { useAccountStatusController } from './useAccountStatusController';
import type { useSessionController } from './useSessionController';
import type { CleanAuthSubmitRequest } from './components/CleanAuthSubmitWebView';
import { nodeSeekLoginCookies } from './accountSessionSnapshot';
import { isVerificationRequiredResult } from './useAccountReconciliation';

type SiteLogout = {
  request: CleanAuthSubmitRequest;
  trace: ReturnType<typeof beginDiagnosticTrace>;
  isCurrent: () => boolean;
  resolve: (result: Stage2ResultMessage | undefined) => void;
} & ({ phase: 'preparing' | 'awaiting-dispatch' | 'submitting' } | { phase: 'checking'; result?: Stage2ResultMessage });

async function readNodeSeekSessionNames() {
  const cookies = await readManagedCookieHeader(sourceCatalog.nodeseek.baseUrl + '/');
  if (cookies.status === 'ok')
    return cookieNamesFromHeader(cookies.header).filter((name) => nodeSeekLoginCookies.includes(name));
}

type LogoutInputs = {
  status: Pick<
    ReturnType<typeof useAccountStatusController>,
    'beginAccountSessionClear' | 'setLogoutPending' | 'readAccountSessionSnapshot'
  >;
  readSessionRuntimeSnapshot: (source: SessionSite) => SessionRuntimeSnapshot;
  registry: ReturnType<typeof createAuthSurfaceRegistry>;
  owner: AbortSignal;
  acquireLogoutRoute: () => Promise<AbortSignal | void>;
  cancelLinuxDoBrowserHandoff: () => void;
  clearManagedLoginState: ReturnType<typeof useSessionController>['clearManagedLoginState'];
  setLinuxDoBarrier: (blocked: true, reason: 'explicit-clear') => Promise<void>;
  handoffLinuxDoCookies: () => Promise<void>;
  getVisibleContentSources: () => readonly Source[];
  probeAfterLogout: (source: SessionSite) => Promise<AccountReconcileResult>;
  checkSiteAccount: (source: SessionSite) => Promise<AccountReconcileResult>;
  offerAccountVerification: (site: SessionSite, purpose: 'logout') => boolean;
};

export function useSiteLogout({
  enabledSessionSources,
  readLiveNetworkProxyStatus,
  webViewBlockMessage,
  notify
}: {
  enabledSessionSources: readonly SessionSite[];
  readLiveNetworkProxyStatus: () => CurrentNetworkProxyStatus;
  webViewBlockMessage: string;
  notify: (message: string) => void;
}) {
  const siteLogoutSequence = useRef(0);
  const siteLogoutRef = useRef<Partial<Record<SessionSite, SiteLogout>>>({});
  const [siteLogouts, setSiteLogouts] = useState(siteLogoutRef.current);
  const setSiteLogout = useCallback((site: SessionSite, operation?: SiteLogout) => {
    const next = { ...siteLogoutRef.current };
    if (operation) next[site] = operation;
    else delete next[site];
    siteLogoutRef.current = next;
    setSiteLogouts(next);
  }, []);
  const isLoggingOut = useCallback((source: SessionSite) => !!siteLogoutRef.current[source], []);
  const cancelLogoutWaiters = useCallback(() => {
    for (const operation of Object.values(siteLogoutRef.current)) operation.resolve(undefined);
  }, []);
  const notifyIfLoggingOut = (site: SessionSite) => {
    if (!siteLogoutRef.current[site]) return false;
    notify(`正在退出 ${sourceCatalog[site].label}，请稍候。`);
    return true;
  };
  const startSiteLogout = async (
    site: SessionSite,
    {
      status,
      readSessionRuntimeSnapshot,
      registry,
      owner,
      acquireLogoutRoute,
      cancelLinuxDoBrowserHandoff,
      clearManagedLoginState,
      setLinuxDoBarrier,
      handoffLinuxDoCookies,
      getVisibleContentSources,
      probeAfterLogout,
      checkSiteAccount,
      offerAccountVerification
    }: LogoutInputs
  ) => {
    const { beginAccountSessionClear, setLogoutPending, readAccountSessionSnapshot } = status;
    if (notifyIfLoggingOut(site)) return;
    if (readAccountSessionSnapshot(site).logoutPending) {
      const result = await checkSiteAccount(site);
      if (isVerificationRequiredResult(result) && offerAccountVerification(site, 'logout')) return;
      notify(
        result.status === 'anonymous'
          ? '已退出登录。'
          : result.status === 'same'
            ? '原站仍然登录，可以重新退出。'
            : '退出待确认，可稍后再次核对。'
      );
      return;
    }
    const snapshot = readSessionRuntimeSnapshot(site);
    const user = readAccountSessionSnapshot(site).currentUser;
    if (!isConfirmedWritableSnapshot(snapshot) || !user) {
      notify('请先确认当前站点的登录状态。');
      return;
    }
    const preparation = registry.preparations[site];
    const attemptId = `logout-${++siteLogoutSequence.current}`;
    const request = { site, attemptId, submitScript: buildSiteLogoutScript(site, attemptId, user.username) };
    const ownsIdentity = (current: SessionRuntimeSnapshot) =>
      !owner.aborted && siteLogoutRef.current[site]?.request === request && isSameSessionScope(current, snapshot);
    const ownsLogoutIdentity = () => ownsIdentity(readSessionRuntimeSnapshot(site));
    let route: AbortSignal | void = undefined;
    const onRouteChange = () => {
      const current = siteLogoutRef.current[site];
      if (current?.request === request) interruptLogout(current, 'stale');
    };
    const isCurrent = () => {
      const current = readSessionRuntimeSnapshot(site);
      return (
        !route?.aborted &&
        ownsIdentity(current) &&
        current.sourceEnabled === true &&
        registry.preparations[site] === preparation
      );
    };
    const submission = Promise.withResolvers<Stage2ResultMessage | undefined>();
    const trace = beginDiagnosticTrace('credential', 'site-logout', { source: site });
    const operation = { request, trace, isCurrent, resolve: submission.resolve };
    let hadNodeSeekSession = false;
    let verifyAfterClose = false;
    let remotelySignedOut = false;
    const rollback = () => setLogoutPending(site, false, ownsLogoutIdentity);
    beginAccountSessionClear(site);
    setSiteLogout(site, { ...operation, phase: 'preparing' });
    try {
      try {
        route = await acquireLogoutRoute();
        route?.addEventListener('abort', onRouteChange, { once: true });
        if (site === 'linuxdo' && isCurrent()) {
          cancelLinuxDoBrowserHandoff();
          await setLinuxDoBarrier(true, 'explicit-clear');
        }
        if (site === 'nodeseek' && isCurrent())
          hadNodeSeekSession = (await readNodeSeekSessionNames())?.includes('session') === true;
        if (isCurrent() && !(await setLogoutPending(site, true, ownsLogoutIdentity)))
          throw new Error('本机退出记录未保存');
        if (!isCurrent()) {
          finishDiagnosticTrace(trace, 'stale', { source: site, didAttemptWrite: false });
          await rollback();
          return;
        }
        const blockMessage = readLiveNetworkProxyStatus().blockMessage;
        if (blockMessage) throw new Error(blockMessage);
      } catch (error) {
        finishDiagnosticTrace(trace, 'failure', { source: site, didAttemptWrite: false });
        if (error instanceof AccountSessionWritePendingError) {
          notify('本机记录仍在保存，未向原站发送退出请求，请稍后核对账号。');
          return;
        }
        if (readAccountSessionSnapshot(site).logoutPending) await rollback().catch(() => undefined);
        notify('未向原站发送退出请求，请稍后重试。');
        return;
      }
      setSiteLogout(site, { ...operation, phase: 'awaiting-dispatch' });
      // Resume once, after the submitting WebView has unmounted. An interrupted write stays pending.
      const result = await submission.promise;
      if (!result || owner.aborted) return;
      const challenged = 'reason' in result && result.reason === 'cf-challenge';
      if (!result.writeSent) {
        await rollback();
        if (isCurrent()) {
          if (challenged) verifyAfterClose = true;
          else notify(('message' in result && result.message) || '退出请求尚未发送，可以重试。');
        }
        return;
      }
      if (!isCurrent()) return;
      if (result.outcome === 'logout-submit') {
        remotelySignedOut =
          result.receipt === 'discourse-logout' ||
          result.receipt === 'yaohuo-login-form' ||
          (result.receipt === 'nodeseek-response' &&
            hadNodeSeekSession &&
            (await readNodeSeekSessionNames())?.length === 0);
      }
      if (!isCurrent()) return;
      if (!remotelySignedOut) {
        const checked = await probeAfterLogout(site);
        if (!isCurrent()) return;
        if (checked.status !== 'anonymous') {
          if (checked.status !== 'stale' && (challenged || isVerificationRequiredResult(checked))) {
            verifyAfterClose = true;
            return;
          }
          notify(
            checked.status === 'same' || checked.status === 'changed'
              ? '原站仍然登录，可以重新退出。'
              : '退出待确认，可稍后再次核对。'
          );
          return;
        }
        remotelySignedOut = true;
      }
      const ownsClear = beginAccountSessionClear(site);
      if (site === 'linuxdo') cancelLinuxDoBrowserHandoff();
      if (await clearManagedLoginState(site, () => isCurrent() && ownsClear())) notify('已退出登录。');
    } catch {
      if (isCurrent())
        notify(remotelySignedOut ? '原站已退出，本机登录状态清理未完成。' : '暂时无法确认原站是否已退出。');
    } finally {
      route?.removeEventListener('abort', onRouteChange);
      const shouldOffer = verifyAfterClose && isCurrent();
      if (!owner.aborted && siteLogoutRef.current[site]?.request === request) {
        try {
          if (
            site === 'linuxdo' &&
            getVisibleContentSources().includes('linuxdo') &&
            !hasAuthSurfaceBarrierForSource(registry, 'linuxdo')
          ) {
            await handoffLinuxDoCookies();
          }
        } catch {
          notify('暂时无法恢复 linux.do 的会话读取，请稍后刷新。');
        } finally {
          if (siteLogoutRef.current[site]?.request === request) setSiteLogout(site);
        }
        if (shouldOffer && !offerAccountVerification(site, 'logout')) notify('退出需要网站验证，请稍后核对账号。');
      }
    }
  };
  const claimLogoutSubmission = useCallback(
    (request: CleanAuthSubmitRequest) => {
      const current = siteLogoutRef.current[request.site];
      if (!current || current.request !== request) return false;
      if (current.phase === 'submitting') return 'already-sent' as const;
      if (current.phase !== 'awaiting-dispatch' || !current.isCurrent() || readLiveNetworkProxyStatus().blockMessage)
        return false;
      // Once the script is handed to the WebView, interruption cannot prove that the write was unsent.
      setSiteLogout(request.site, { ...current, phase: 'submitting' });
      return true;
    },
    [readLiveNetworkProxyStatus, setSiteLogout]
  );
  const onSiteLogoutResult = useCallback(
    (result: Stage2ResultMessage) => {
      const current = siteLogoutRef.current[result.site];
      if (
        (current?.phase !== 'awaiting-dispatch' && current?.phase !== 'submitting') ||
        current.request.site !== result.site ||
        current.request.attemptId !== result.attemptId
      )
        return;
      finishDiagnosticTrace(current.trace, result.outcome === 'logout-submit' ? 'success' : 'partial', {
        source: result.site,
        didAttemptWrite: result.writeSent,
        reason: !('reason' in result)
          ? undefined
          : result.reason === 'cf-challenge'
            ? 'verification_required'
            : result.reason === 'network-error'
              ? 'network_error'
              : result.reason === 'timeout'
                ? 'timeout'
                : undefined,
        status: 'status' in result ? result.status : undefined,
        accountEvidence: result.outcome === 'logout-submit' ? result.receipt : undefined
      });
      setSiteLogout(result.site, { ...current, phase: 'checking', result });
    },
    [setSiteLogout]
  );
  const interruptLogout = useCallback(
    (current: SiteLogout, reason: 'source_disabled' | 'stale') => {
      const { site, attemptId } = current.request;
      // Preparation checks its route after saving. Once dispatched, only a receipt can settle a write.
      if (current.phase === 'awaiting-dispatch') {
        onSiteLogoutResult({
          type: 'stage2-result',
          site,
          attemptId,
          outcome: 'uncertain',
          reason: 'stale',
          writeSent: false
        });
      } else if (current.phase === 'submitting') {
        finishDiagnosticTrace(current.trace, 'stale', { source: site, reason });
        setSiteLogout(site, { ...current, phase: 'checking' });
      }
    },
    [onSiteLogoutResult, setSiteLogout]
  );
  const logoutProxyBlocked = Boolean(webViewBlockMessage || readLiveNetworkProxyStatus().blockMessage);
  useEffect(() => {
    for (const current of Object.values(siteLogouts)) {
      if (siteLogoutRef.current[current.request.site] !== current) continue;
      if (current.phase === 'checking') {
        current.resolve(current.result);
        continue;
      }
      const disabled = !enabledSessionSources.includes(current.request.site);
      if (disabled || logoutProxyBlocked) interruptLogout(current, disabled ? 'source_disabled' : 'stale');
    }
  }, [enabledSessionSources, logoutProxyBlocked, interruptLogout, siteLogouts]);

  const logouts = logoutProxyBlocked
    ? []
    : Object.values(siteLogouts)
        .filter(
          (op) =>
            (op.phase === 'awaiting-dispatch' || op.phase === 'submitting') &&
            enabledSessionSources.includes(op.request.site)
        )
        .map((op) => ({
          request: op.request,
          onResult: onSiteLogoutResult,
          canSubmit: () => claimLogoutSubmission(op.request)
        }));
  return {
    isLoggingOut,
    isLoggingOutForRender: (site: SessionSite) => !!siteLogouts[site],
    cancelLogoutWaiters,
    notifyIfLoggingOut,
    startSiteLogout,
    logoutProxyBlocked,
    logouts
  };
}
