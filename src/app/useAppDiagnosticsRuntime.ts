import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { Screen } from '@/ui/navigation/types';
import {
  CURRENT_ANDROID_VERSION_CODE,
  CURRENT_APP_VERSION,
  CURRENT_EXPO_VERSION,
  CURRENT_REACT_NATIVE_VERSION
} from '@/platform/update/appUpdate';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';

interface AppDiagnostics {
  accountSessionViewModels: SiteSessionViewModels;
  appUpdateBusy: boolean;
  dimensions: { height: number; width: number };
  fontScale: number;
  getCurrentScreen: () => Screen;
  subscribeNavigation: (listener: () => void) => () => void;
  proxyEnabled: boolean;
  statusBusy: boolean;
  themeDark: boolean;
}
export function useAppDiagnosticsRuntime({
  accountSessionViewModels,
  appUpdateBusy,
  dimensions: { width, height },
  fontScale,
  getCurrentScreen,
  subscribeNavigation,
  proxyEnabled,
  statusBusy,
  themeDark
}: AppDiagnostics) {
  const screen = useSyncExternalStore(subscribeNavigation, getCurrentScreen);
  const isBusy = screen === 'more' ? appUpdateBusy || statusBusy : undefined;
  useEffect(() => {
    const state = isBusy === undefined ? { emptyReason: 'route-owned' as const } : { isBusy };
    finishDiagnosticTrace(beginDiagnosticTrace('app', 'page-state', { screen, ...state }), 'success');
  }, [screen, isBusy]);
  const { linuxdo, nodeseek, yaohuo } = accountSessionViewModels;
  const metadata = useMemo(
    () => ({
      androidApiLevel: Platform.OS === 'android' ? Platform.Version : undefined,
      appVersion: CURRENT_APP_VERSION,
      versionCode: CURRENT_ANDROID_VERSION_CODE,
      expoVersion: CURRENT_EXPO_VERSION,
      reactNativeVersion: CURRENT_REACT_NATIVE_VERSION,
      deviceModel: Platform.OS === 'android' ? Platform.constants.Model : undefined,
      linuxDoSession: linuxdo.status,
      nodeSeekSession: nodeseek.status,
      yaohuoSession: yaohuo.status,
      fontScale,
      proxyEnabled,
      screenHeight: height,
      screenWidth: width,
      theme: themeDark ? ('dark' as const) : ('light' as const)
    }),
    [width, height, fontScale, proxyEnabled, themeDark, linuxdo.status, nodeseek.status, yaohuo.status]
  );
  return { metadata };
}
