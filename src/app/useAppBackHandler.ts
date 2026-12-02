import { useEffect } from 'react';
import { BackHandler } from 'react-native';
import type { Screen } from '@/ui/navigation/types';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { currentAppRoute, isNativeStackScreen, navigateMainTab, navigationRef } from './appNavigation';

export function useAppBackHandler({
  closeTopmostAccountSurface,
  getCurrentScreen
}: {
  closeTopmostAccountSurface: () => DiagnosticFields['state'] | null;
  getCurrentScreen: () => Screen;
}) {
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      const currentScreen = getCurrentScreen();
      const trace = beginDiagnosticTrace('navigation', 'hardware-back', { screen: currentScreen });
      const closedSurface = closeTopmostAccountSurface();
      if (closedSurface) {
        markDiagnosticStage(trace, 'guard', { state: closedSurface });
        finishDiagnosticTrace(trace, 'success', { state: closedSurface });
        return true;
      }
      if (isNativeStackScreen()) {
        finishDiagnosticTrace(trace, 'noop', { state: 'native-stack-back' });
        return false;
      }
      if (currentScreen !== 'feed' && navigationRef.isReady()) {
        if (currentAppRoute().screen !== 'feed') navigateMainTab('feed');
        markDiagnosticStage(trace, 'guard', { state: 'feed-return' });
        finishDiagnosticTrace(trace, 'success', { state: 'feed-return' });
        return true;
      }
      finishDiagnosticTrace(trace, 'noop', { state: 'system-back' });
      return false;
    });
    return () => subscription.remove();
  }, [closeTopmostAccountSurface, getCurrentScreen]);
}
