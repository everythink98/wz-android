import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, BackHandler } from 'react-native';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { AppDialog } from '@/ui/controls/appDialog';
import type { Screen } from '@/ui/navigation/types';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { currentAppRoute, isNativeStackScreen, navigateMainTab, navigationRef } from './appNavigation';

const EXIT_CONFIRMATION_MS = 2000;

export function useAppBackHandler({
  routesReady,
  linuxDoVerificationVisible,
  closeTopmostAccountSurface,
  getCurrentScreen,
  subscribeNavigation
}: {
  routesReady: boolean;
  linuxDoVerificationVisible: boolean;
  closeTopmostAccountSurface: () => DiagnosticFields['state'] | null;
  getCurrentScreen: () => Screen;
  subscribeNavigation: (listener: () => void) => () => void;
}) {
  const [showExitHint, setShowExitHint] = useState(false);
  const pending = useRef<{ pressedAt: number; timeout: ReturnType<typeof setTimeout> } | null>(null);
  const reset = useCallback(() => {
    if (!pending.current) return;
    clearTimeout(pending.current.timeout);
    pending.current = null;
    setShowExitHint(false);
  }, []);
  const closeOverlay = useLatestCallback(() => {
    // Android delivers Back to Modal once its window is shown. Cover the opening frame too.
    if (AppDialog.dismiss()) {
      reset();
      return true;
    }
    const closedSurface = closeTopmostAccountSurface();
    if (!closedSurface) return false;
    reset();
    const trace = beginDiagnosticTrace('navigation', 'hardware-back', { screen: getCurrentScreen() });
    markDiagnosticStage(trace, 'guard', { state: closedSurface });
    finishDiagnosticTrace(trace, 'success', { state: closedSurface });
    return true;
  });
  useEffect(() => {
    // Subscribe after the navigation container, including when bootstrapping delays its mount.
    if (!routesReady) return;
    const unsubscribe = subscribeNavigation(reset);
    const appState = AppState.addEventListener('change', reset);
    const blur = AppState.addEventListener('blur', reset);
    const subscription = BackHandler.addEventListener('hardwareBackPress', ({ timeStamp }) => {
      if (closeOverlay()) return true;
      const currentScreen = getCurrentScreen();
      const trace = beginDiagnosticTrace('navigation', 'hardware-back', { screen: currentScreen });
      if (isNativeStackScreen()) {
        reset();
        finishDiagnosticTrace(trace, 'noop', { state: 'native-stack-back' });
        return false;
      }
      if (currentScreen !== 'feed' && navigationRef.isReady()) {
        reset();
        if (currentAppRoute().screen !== 'feed') navigateMainTab('feed');
        markDiagnosticStage(trace, 'guard', { state: 'feed-return' });
        finishDiagnosticTrace(trace, 'success', { state: 'feed-return' });
        return true;
      }
      if (navigationRef.isReady() && navigationRef.getCurrentRoute()?.name === 'feed' && !navigationRef.canGoBack()) {
        const elapsed = pending.current ? timeStamp - pending.current.pressedAt : Infinity;
        reset();
        if (elapsed < 0 || elapsed >= EXIT_CONFIRMATION_MS) {
          pending.current = { pressedAt: timeStamp, timeout: setTimeout(reset, EXIT_CONFIRMATION_MS) };
          setShowExitHint(true);
          finishDiagnosticTrace(trace, 'success', { state: 'exit-hint' });
          return true;
        }
      }
      finishDiagnosticTrace(trace, 'noop', { state: 'system-back' });
      return false;
    });
    return () => {
      subscription.remove();
      appState.remove();
      blur.remove();
      unsubscribe();
      reset();
    };
  }, [closeOverlay, getCurrentScreen, reset, routesReady, subscribeNavigation]);
  useEffect(() => {
    // Inline verification sits above page-specific handlers. Restore their priority on close.
    if (routesReady && !linuxDoVerificationVisible) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', closeOverlay);
    return () => subscription.remove();
  }, [closeOverlay, linuxDoVerificationVisible, routesReady]);
  return showExitHint;
}
