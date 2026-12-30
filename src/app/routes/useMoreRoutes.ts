import { useMemo } from 'react';
import type { useReaderRuntime } from '../useReaderRuntime';
import type { AccountRuntime as Account } from '@/features/account/accountCapabilities';
import type { StoreRouteRuntimeValue } from '@/features/store/StoreRouteRuntime';
import type { MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import {
  openLibraryRoute,
  openNodeSeekCreditsRoute,
  openLinuxDoStoreRoute,
  openLinuxDoCreditRoute
} from '../appNavigation';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';

type MoreInputs = {
  appActive: boolean;
  enabledSessionSources: MoreRouteRuntimeValue['account']['enabledSessionSources'];
  read: Pick<
    Account['read'],
    'readGateway' | 'accountSessionViewModels' | 'statusBusy' | 'forumSessionEpochs' | 'checkRestoredAccount'
  >;
  center: Account['center'];
  startupRecovery: Account['hosts']['startupRecovery'];
  closePanels: Account['hosts']['closePanels'];
  surfaces: Account['hosts']['surfaces'];
  networkRuntime: MoreRouteRuntimeValue['proxy'];
  reader: Pick<
    ReturnType<typeof useReaderRuntime>,
    'readerStatus' | 'updateSettings' | 'importBackup' | 'exportBackup'
  >;
  settings: MoreRouteRuntimeValue['reader']['settings'];
  getCurrentScreen: MoreRouteRuntimeValue['diagnostics']['getCurrentScreen'];
  diagnosticMetadata: MoreRouteRuntimeValue['diagnostics']['metadata'];
  updateRuntime: MoreRouteRuntimeValue['update'];
  notify: MoreRouteRuntimeValue['notify'];
};

const library: MoreRouteRuntimeValue['library'] = {
  open: (tab) => {
    openLibraryRoute(tab);
  }
};

function useMoreProxy(networkRuntime: MoreRouteRuntimeValue['proxy']) {
  const { networkProxyFetcher } = networkRuntime;
  return useMemo<MoreRouteRuntimeValue['proxy']>(
    () => ({
      activeProfile: networkRuntime.activeProfile,
      applyError: networkRuntime.applyError,
      applyStatus: networkRuntime.applyStatus,
      canResetDamagedConfiguration: networkRuntime.canResetDamagedConfiguration,
      confirmedState: networkRuntime.confirmedState,
      effectiveMode: networkRuntime.effectiveMode,
      systemNetwork: networkRuntime.systemNetwork,
      readSignal: networkRuntime.readSignal,
      proxyState: networkRuntime.proxyState,
      summary: networkRuntime.summary,
      deleteProxyProfile: networkRuntime.deleteProxyProfile,
      readNetworkSettingsForEdit: networkRuntime.readNetworkSettingsForEdit,
      selectProxyProfile: networkRuntime.selectProxyProfile,
      setNetworkMode: networkRuntime.setNetworkMode,
      networkProxyFetcher,
      upsertProxyProfile: networkRuntime.upsertProxyProfile
    }),
    [
      networkRuntime.activeProfile,
      networkRuntime.applyError,
      networkRuntime.applyStatus,
      networkRuntime.canResetDamagedConfiguration,
      networkRuntime.confirmedState,
      networkRuntime.effectiveMode,
      networkRuntime.systemNetwork,
      networkRuntime.readSignal,
      networkRuntime.proxyState,
      networkRuntime.summary,
      networkRuntime.deleteProxyProfile,
      networkRuntime.readNetworkSettingsForEdit,
      networkRuntime.selectProxyProfile,
      networkRuntime.setNetworkMode,
      networkProxyFetcher,
      networkRuntime.upsertProxyProfile
    ]
  );
}

export function useMoreRoutes({
  appActive,
  enabledSessionSources,
  read: { readGateway, accountSessionViewModels, checkRestoredAccount, statusBusy, forumSessionEpochs },
  center,
  startupRecovery,
  closePanels,
  surfaces,
  networkRuntime,
  reader: { readerStatus, updateSettings, importBackup, exportBackup },
  settings,
  getCurrentScreen,
  diagnosticMetadata,
  updateRuntime,
  notify
}: MoreInputs) {
  const { networkProxyFetcher } = networkRuntime;
  const accountCommand = useLatestCallback(center.handleAccountCenterCommand);
  const moreProxyRuntime = useMoreProxy(networkRuntime);
  const gateway = useMemo<MoreRouteRuntimeValue['account']['read']['gateway']>(
    () => ({
      getReadPlan: readGateway.getReadPlan,
      getReadPlans: readGateway.getReadPlans,
      getUserDetails: readGateway.getUserDetails,
      getNodeSeekAccountOverview: readGateway.getNodeSeekAccountOverview,
      getYaohuoAccountOverview: readGateway.getYaohuoAccountOverview,
      getNodeSeekAttendanceBoard: readGateway.getNodeSeekAttendanceBoard,
      getNodeSeekCredits: readGateway.getNodeSeekCredits,
      getNodeSeekStardustCredits: readGateway.getNodeSeekStardustCredits,
      getLinuxDoCreditAccount: readGateway.getLinuxDoCreditAccount,
      getLinuxDoCreditTransactions: readGateway.getLinuxDoCreditTransactions
    }),
    [readGateway]
  );

  const refreshMoreLinuxDoLevel = useLatestCallback(center.linuxDoLevel.refreshLinuxDoLevel);
  const closeMoreAccountPanels = useLatestCallback(closePanels);
  const moreAccountRuntime = useMemo<MoreRouteRuntimeValue['account']>(
    () => ({
      active: appActive,
      startupRecovery,
      enabledSessionSources,
      read: {
        gateway,
        sessions: accountSessionViewModels,
        checkRestoredAccount,
        statusBusy
      },
      center: {
        linuxDoCredit: {
          open: center.linuxDoCredit.open,
          connectSilently: center.linuxDoCredit.connectSilently,
          busy: center.linuxDoCredit.busy
        },
        openLinuxDoStore: openLinuxDoStoreRoute,
        openLinuxDoCredit: openLinuxDoCreditRoute,
        openCredits: openNodeSeekCreditsRoute,
        command: accountCommand,
        credentials: {
          summaries: center.credentials.credentialSummaries,
          pendingFillSite: center.credentials.pendingCredentialFillSite
        },
        linuxDoLevel: {
          busy: center.linuxDoLevel.linuxDoLevelBusy,
          error: center.linuxDoLevel.linuxDoLevelError,
          profile: center.linuxDoLevel.linuxDoLevelProfile,
          refresh: refreshMoreLinuxDoLevel
        },
        nodeImageKey: center.nodeImage.key,
        nodeSeek: {
          busy: center.nodeSeek.busy,
          state: center.nodeSeek.state,
          checkIn: center.nodeSeek.checkIn,
          observeBoard: center.nodeSeek.observeBoard
        }
      },
      surfaces: {
        closeAll: closeMoreAccountPanels,
        linuxdo: surfaces.linuxdo,
        nodeseek: surfaces.nodeseek,
        yaohuo: surfaces.yaohuo
      }
    }),
    [
      appActive,
      startupRecovery,
      enabledSessionSources,
      gateway,
      accountSessionViewModels,
      checkRestoredAccount,
      statusBusy,
      accountCommand,
      center.linuxDoCredit.open,
      center.linuxDoCredit.connectSilently,
      center.linuxDoCredit.busy,
      center.credentials.credentialSummaries,
      center.credentials.pendingCredentialFillSite,
      center.linuxDoLevel.linuxDoLevelBusy,
      center.linuxDoLevel.linuxDoLevelError,
      center.linuxDoLevel.linuxDoLevelProfile,
      refreshMoreLinuxDoLevel,
      center.nodeImage.key,
      center.nodeSeek.busy,
      center.nodeSeek.state,
      center.nodeSeek.checkIn,
      center.nodeSeek.observeBoard,
      closeMoreAccountPanels,
      surfaces.linuxdo,
      surfaces.nodeseek,
      surfaces.yaohuo
    ]
  );
  const moreRouteRuntime = useMemo<MoreRouteRuntimeValue>(
    () => ({
      account: moreAccountRuntime,
      diagnostics: {
        getCurrentScreen,
        metadata: diagnosticMetadata
      },
      notify,
      library,
      proxy: moreProxyRuntime,
      reader: {
        settings,
        updateSettings,
        status: readerStatus,
        importBackup,
        exportBackup
      },
      update: updateRuntime
    }),
    [
      moreAccountRuntime,
      moreProxyRuntime,
      updateSettings,
      diagnosticMetadata,
      getCurrentScreen,
      notify,
      settings,
      importBackup,
      readerStatus,
      updateRuntime,
      exportBackup
    ]
  );
  const storeRouteRuntime = useMemo<StoreRouteRuntimeValue>(
    () => ({
      active: appActive,
      enabled: enabledSessionSources.includes('linuxdo'),
      session: accountSessionViewModels.linuxdo,
      sessionEpoch: forumSessionEpochs.linuxdo,
      access: center.store,
      readSignal: networkRuntime.readSignal,
      fetcher: networkProxyFetcher,
      notify,
      accountCommand
    }),
    [
      appActive,
      enabledSessionSources,
      accountSessionViewModels.linuxdo,
      forumSessionEpochs.linuxdo,
      center.store,
      networkRuntime.readSignal,
      networkProxyFetcher,
      notify,
      accountCommand
    ]
  );
  return { moreRouteRuntime, storeRouteRuntime };
}
