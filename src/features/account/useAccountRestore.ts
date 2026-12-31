import { useCallback } from 'react';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { AccountCheckAction, SessionSite } from '@/domain/session/siteSessionState';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { useAccountReconciliation } from './useAccountReconciliation';
import type { useAccountStatusController } from './useAccountStatusController';
import type { useLocalIdentityRestore } from './useLocalIdentityRestore';

type RestoreInputs = {
  enabledSources: readonly SessionSite[];
  identity: Pick<ReturnType<typeof useLocalIdentityRestore>, 'ready' | 'error' | 'isSourceIdentityFailed' | 'retry'>;
  status: Pick<
    ReturnType<typeof useAccountStatusController>,
    | 'hydrated'
    | 'restoreFailed'
    | 'readAccountSessionSnapshot'
    | 'restoredAccountAction'
    | 'retryStoredAccounts'
    | 'retryStoredSite'
    | 'refreshAccountStatus'
  >;
  reconcileAccountStatus: ReturnType<typeof useAccountReconciliation>['reconcileAccountStatus'];
};

export function useAccountRestore({ enabledSources, identity, status, reconcileAccountStatus }: RestoreInputs) {
  const { isSourceIdentityFailed, retry: retryIdentity } = identity;
  const { readAccountSessionSnapshot, retryStoredAccounts, retryStoredSite } = status;
  const startupRestoreError = identity.error || (status.restoreFailed ? '本机账号记录读取失败，请重试' : '');
  const isSiteRestoreFailed = useCallback(
    (source: SessionSite) => readAccountSessionSnapshot(source).restoreFailed || isSourceIdentityFailed(source),
    [isSourceIdentityFailed, readAccountSessionSnapshot]
  );
  const retryStartupRestore = useCallback(() => {
    retryIdentity();
    retryStoredAccounts();
  }, [retryIdentity, retryStoredAccounts]);
  const retrySiteRestore = useCallback(
    async (source: SessionSite) => {
      if (isSourceIdentityFailed(source)) retryIdentity(source);
      if (readAccountSessionSnapshot(source).restoreFailed) await retryStoredSite(source);
    },
    [isSourceIdentityFailed, retryIdentity, retryStoredSite, readAccountSessionSnapshot]
  );

  const checkRestoredAccount = useLatestCallback((site: SessionSite, action: AccountCheckAction = 'initial') => {
    if (status.restoredAccountAction(site) === action)
      return reconcileAccountStatus(site, { initialRestore: action === 'initial' });
  });
  const reconcileForRead = useLatestCallback(
    async (site: SessionSite, action?: AccountCheckAction): Promise<AccountReconcileResult> => {
      if (isSiteRestoreFailed(site)) {
        if (action !== 'initial') await retrySiteRestore(site);
        return { status: 'stale' };
      }
      return action ? (checkRestoredAccount(site, action) ?? { status: 'stale' }) : reconcileAccountStatus(site);
    }
  );

  async function refresh(onSiteChecked?: (site: SessionSite) => void | Promise<unknown>) {
    if (enabledSources.some(isSiteRestoreFailed)) {
      // The snapshot owner also retries a failed migration marker. Only enabled identities may retry here.
      retryStoredAccounts();
      for (const site of enabledSources) if (isSourceIdentityFailed(site)) retryIdentity(site);
      return;
    }
    if (!identity.ready || !status.hydrated) {
      if (startupRestoreError) retryStartupRestore();
      return;
    }
    await status.refreshAccountStatus({
      onSiteChecked,
      reconcile: (site) => reconcileAccountStatus(site, { foreground: true })
    });
  }

  return {
    startupRestoreError,
    retryStartupRestore,
    isSiteRestoreFailed,
    retrySiteRestore,
    checkRestoredAccount,
    reconcileForRead,
    refresh
  };
}
