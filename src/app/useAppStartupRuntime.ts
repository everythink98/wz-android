import { useEffect, useState } from 'react';
import * as SplashScreen from 'expo-splash-screen';
import { preloadSearchHistory } from '@/features/search/searchHistoryStorage';
import { pruneDiagnosticExports } from '@/platform/diagnostics/diagnosticExportFiles';
import { recordDiagnosticError, beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { recordStartupPhase } from '@/platform/diagnostics/startupTiming';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { navigationRef } from './appNavigation';

const startupError = (error: unknown) => recordDiagnosticError('app', 'startup', error);

export function holdNativeSplashUntilLayout() {
  try {
    void SplashScreen.preventAutoHideAsync().catch(startupError);
    SplashScreen.setOptions({ duration: 0, fade: false });
  } catch (error) {
    startupError(error);
  }
}

function maintenance() {
  preloadSearchHistory();
  const trace = beginDiagnosticTrace('diagnostic', 'export-cleanup');
  try {
    pruneDiagnosticExports();
    finishDiagnosticTrace(trace, 'success');
  } catch (error) {
    finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
  }
}

// 路由派发可能同步切换当前页，只有派发结束后才可认领布局。
function startup(deliver: () => void, visible: () => string) {
  let phase: 'waiting' | 'navigating' | 'layout' | 'ready' = 'waiting';
  const laidOut = new Set<string>();
  let mounted = true;
  let splash = true;
  let idle: number | undefined;

  function reveal() {
    if (!mounted || !splash) return;
    splash = false;
    try {
      SplashScreen.hide();
      recordStartupPhase('splash-hidden');
    } catch (error) {
      startupError(error);
    }
  }

  function check() {
    if (!mounted || phase !== 'layout' || !laidOut.has(visible())) return;
    phase = 'ready';
    laidOut.clear();
    recordStartupPhase('page-layout');
    recordStartupPhase('page-ready');
    reveal();
    if (mounted && typeof requestIdleCallback === 'function')
      idle = requestIdleCallback(() => {
        idle = undefined;
        if (mounted) maintenance();
      });
  }

  return {
    mount() {
      mounted = true;
      recordStartupPhase('react-mounted');
      return () => {
        mounted = false;
        if (idle !== undefined) cancelIdleCallback(idle);
      };
    },
    controls: {
      iconSource: { uri: 'reader_app_icon' },
      onRecoveryLayout: reveal,
      onRouteChange: check,
      onLayout(key: string) {
        if (!mounted || phase === 'ready') return;
        laidOut.add(key);
        check();
      },
      onReady() {
        if (!mounted || phase !== 'waiting') return;
        phase = 'navigating';
        recordStartupPhase('navigation-ready');
        try {
          deliver();
        } finally {
          phase = 'layout';
          check();
        }
      }
    }
  };
}

export function useAppStartupRuntime(
  onNavigationReady?: () => void,
  getCurrentRouteKey = () => navigationRef.getCurrentRoute()?.key ?? ''
) {
  const deliver = useLatestCallback(() => onNavigationReady?.());
  const route = useLatestCallback(getCurrentRouteKey);
  const [owner] = useState(() => startup(deliver, route));
  useEffect(() => owner.mount(), [owner]);
  return owner.controls;
}
