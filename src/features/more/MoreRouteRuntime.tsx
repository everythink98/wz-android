import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { ReaderSettings } from '@/domain/reader/readerData';
import type { ReaderSettingsUpdate, ReaderStatus } from '@/domain/reader/readerRecordState';
import type { Screen } from '@/ui/navigation/types';
import type { useAppUpdateRuntime } from '@/platform/update/useAppUpdateRuntime';
import type { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { MoreUtilityCapabilities } from './components/MoreUtilityPanels';
import type { useDiagnosticLogController } from './useDiagnosticLogController';
import type { MoreAccountCapabilities } from './components/MoreAccountPanel';

export type MoreRouteRuntimeValue = {
  account: MoreAccountCapabilities;
  diagnostics: {
    getCurrentScreen: () => Screen;
    metadata: Parameters<typeof useDiagnosticLogController>[0]['metadata'];
  };
  notify: (message: string) => void;
  library: MoreUtilityCapabilities['library'];
  proxy: Pick<
    ReturnType<typeof useNetworkProxyRuntime>,
    | 'activeProfile'
    | 'applyError'
    | 'applyStatus'
    | 'canResetDamagedConfiguration'
    | 'confirmedState'
    | 'effectiveMode'
    | 'systemNetwork'
    | 'readSignal'
    | 'deleteProxyProfile'
    | 'proxyState'
    | 'readNetworkSettingsForEdit'
    | 'selectProxyProfile'
    | 'setNetworkMode'
    | 'summary'
    | 'networkProxyFetcher'
    | 'upsertProxyProfile'
  >;
  reader: {
    status: ReaderStatus;
    settings: ReaderSettings;
    updateSettings: (patch: ReaderSettingsUpdate) => void;
    importBackup: (json: string) => Promise<void>;
    exportBackup: () => Promise<string>;
  };
  update: ReturnType<typeof useAppUpdateRuntime>;
};

export const { Provider: MoreRouteRuntimeProvider, useRuntime: useMoreRouteRuntime } =
  createRouteRuntime<MoreRouteRuntimeValue>('MoreRouteRuntimeProvider');
