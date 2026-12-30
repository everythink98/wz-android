import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SplashScreen from 'expo-splash-screen';
import { act, cleanup, fireEvent, renderHook } from '@testing-library/react-native';
import { useAppStartupRuntime } from '@/app/useAppStartupRuntime';
import { peekPreloadedSearchHistory, readStoredSearchHistory } from '@/features/search/searchHistoryStorage';
import { setStartupTimingRecorder, type StartupPhase } from '@/platform/diagnostics/startupTiming';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { Text } from 'react-native';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { AppComposition } from '@/app/AppComposition';
import { Portal } from '@gorhom/portal';
import { AppRoutes } from '@/app/AppRoutes';
import { createAppStyles } from '@/app/styles';
import { useAppRuntime } from '@/app/useAppRuntime';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { render } from '../render';
import { NavigationContext, NavigationRouteContext } from '@react-navigation/native';
import { StartupPageLayoutProvider, useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import type { ComponentProps, ReactNode } from 'react';
import type { ReadGateway } from '@/sources/readGateway';
import { pruneDiagnosticExports } from '@/platform/diagnostics/diagnosticExportFiles';
import { RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { expectCalledOnce, expectNoCalls, expectNoTexts } from '../checks';

const publicMediaReadLanes = { linuxdo: 'public', nodeseek: 'public', yaohuo: 'public' } as const;

jest.mock('@/app/AppRoutes', () => ({ AppRoutes: jest.fn(() => null) }));
jest.mock('@/app/useForumCatalogRuntime', () => ({
  useForumCatalogRuntime: () => ({ categories: [] })
}));
jest.mock('@/app/useAppRuntime', () => ({
  ...jest.requireActual<typeof import('@/app/useAppRuntime')>('@/app/useAppRuntime'),
  useAppRuntime: jest.fn()
}));
jest.mock('@/platform/diagnostics/diagnosticExportFiles', () => ({ pruneDiagnosticExports: jest.fn() }));
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => true),
  setOptions: jest.fn(),
  hide: jest.fn()
}));
jest.mock('react-native-gesture-handler', () => ({ GestureHandlerRootView: 'GestureHandlerRootView' }));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  SafeAreaProvider: 'SafeAreaProvider',
  SafeAreaView: 'SafeAreaView'
}));

describe('App composition bootstrap', () => {
  const forumCatalog = {
    active: false,
    enabledFeedSources: [],
    titleEmojiActive: false,
    readGateway: {
      getReadPlan: jest.fn<ReadGateway['getReadPlan']>(),
      getCategories: jest.fn<ReadGateway['getCategories']>(),
      getEmojiUrls: jest.fn<ReadGateway['getEmojiUrls']>()
    }
  };
  const originalRequestIdleCallback = globalThis.requestIdleCallback;
  const originalCancelIdleCallback = globalThis.cancelIdleCallback;
  let idleCallback: Parameters<typeof globalThis.requestIdleCallback>[0] | undefined;

  beforeEach(() => {
    idleCallback = undefined;
    globalThis.requestIdleCallback = jest.fn<typeof globalThis.requestIdleCallback>((callback) => {
      idleCallback = callback;
      return 1;
    });
    globalThis.cancelIdleCallback = jest.fn();
    jest.mocked(pruneDiagnosticExports).mockReset();
  });

  function startupRuntime(label = '账号') {
    const settings = createEmptyReaderData().settings;
    const theme = createTheme(settings);
    return {
      forumCatalog: {
        getCurrentScreen: () => 'feed' as const,
        subscribeNavigation: () => () => undefined,
        moreBusy: false,
        forScreen: () => forumCatalog
      },
      startupRecovery: null,
      onUserInteraction: jest.fn(),
      accountHost: (<Text>{label}</Text>) as ReturnType<typeof useAppRuntime>['accountHost'],
      appStyles: createAppStyles(theme),
      mediaTransportIdentity: 'loading' as const,
      mediaReadLanes: publicMediaReadLanes,
      readerStyleContext: { settings: resolveReaderStyleSettings(settings), theme },
      routes: null,
      sessionEpochs: { linuxdo: 0, nodeseek: 0, yaohuo: 0 },
      theme
    } satisfies ReturnType<typeof useAppRuntime>;
  }

  function mockNavigationRuntime() {
    const onScreenChange = jest.fn<ComponentProps<typeof AppRoutes>['onScreenChange']>();
    // AppRoutes is replaced at this boundary; only its navigation callbacks and badge are consumed here.
    const routes = {
      feedRouteRuntime: {},
      searchRouteRuntime: {},
      onScreenChange,
      onReady: jest.fn<() => void>(),
      hasUpdateBadge: false,
      hasUnreadNotifications: true
    } as unknown as NonNullable<ReturnType<typeof useAppRuntime>['routes']>;
    const runtime = { ...startupRuntime(), mediaTransportIdentity: 'disabled', routes } satisfies ReturnType<
      typeof useAppRuntime
    >;
    jest.mocked(useAppRuntime).mockReturnValue(runtime);
    return { runtime, routes, onScreenChange };
  }

  it('draws the account verification above a route sheet mounted in the root portal', async () => {
    mockNavigationRuntime();
    jest.mocked(AppRoutes).mockImplementationOnce(() => (
      <Portal>
        <Text>回复浮层</Text>
      </Portal>
    ));
    const view = await render(<AppComposition />);
    expect(view.getAllByText(/回复浮层|账号/).map((node) => node.props.children)).toEqual(['回复浮层', '账号']);
  });

  it('accepts layout only from a currently focused page with its own route key', async () => {
    const report = jest.fn();
    let focused = false;
    const navigation = { isFocused: () => focused } as ComponentProps<typeof NavigationContext.Provider>['value'];
    const wrapper = ({ children }: { children: ReactNode }) => (
      <NavigationContext.Provider value={navigation}>
        <NavigationRouteContext.Provider value={{ key: 'topic-visible', name: 'Topic' }}>
          <StartupPageLayoutProvider value={report}>{children}</StartupPageLayoutProvider>
        </NavigationRouteContext.Provider>
      </NavigationContext.Provider>
    );
    const hook = await renderHook(useStartupPageLayout, { wrapper });
    await act(async () => hook.result.current());
    expect(report).not.toHaveBeenCalled();
    focused = true;
    await act(async () => hook.result.current());
    expect(report).toHaveBeenCalledWith('topic-visible');
  });

  afterEach(async () => {
    await cleanup();
    globalThis.requestIdleCallback = originalRequestIdleCallback;
    globalThis.cancelIdleCallback = originalCancelIdleCallback;
    setStartupTimingRecorder(undefined);
    setDiagnosticWriter(null);
    jest.mocked(SplashScreen.hide).mockClear();
    jest.restoreAllMocks();
  });

  it('primes search history and maintains diagnostic exports during idle time after page ready', async () => {
    const read = jest.spyOn(AsyncStorage, 'getItem').mockResolvedValueOnce('[" Cached ","cached"]');
    const events = captureDiagnosticEvents();
    const hook = await renderHook(() => useAppStartupRuntime(undefined, () => 'feed'));
    await act(async () => hook.result.current.onReady());
    expect(globalThis.requestIdleCallback).not.toHaveBeenCalled();
    await act(async () => hook.result.current.onLayout('background-route'));
    expect(globalThis.requestIdleCallback).not.toHaveBeenCalled();
    await act(async () => hook.result.current.onLayout('feed'));
    expectCalledOnce({ hide: SplashScreen.hide, requestIdleCallback: globalThis.requestIdleCallback });
    expect(pruneDiagnosticExports).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalledWith('reader-search-history');
    expect(idleCallback).toBeDefined();
    jest.mocked(pruneDiagnosticExports).mockImplementationOnce(() => {
      throw new Error('cleanup denied');
    });
    await act(async () => expect(() => idleCallback?.({ didTimeout: false, timeRemaining: () => 5 })).not.toThrow());
    expect(pruneDiagnosticExports).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.filter(([key]) => key === 'reader-search-history')).toHaveLength(1);
    expect(peekPreloadedSearchHistory()).toEqual(['Cached']);
    await expect(readStoredSearchHistory()).resolves.toEqual(['Cached']);
    expect(read.mock.calls.filter(([key]) => key === 'reader-search-history')).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({ area: 'diagnostic', operation: 'export-cleanup', phase: 'finish', outcome: 'failure' })
    );
    await act(async () => hook.result.current.onLayout('feed'));
    expect(globalThis.requestIdleCallback).toHaveBeenCalledTimes(1);
  });

  it('shows an actionable local recovery without mounting navigation or reporting page readiness', async () => {
    const phases: StartupPhase[] = [];
    setStartupTimingRecorder((phase) => phases.push(phase));
    const retry = jest.fn();
    const runtime = {
      ...startupRuntime(),
      startupRecovery: (
        <RecoverableEmptyState message="本地登录身份读取失败，请重试" actionLabel="重试启动" onAction={retry} />
      )
    };
    jest.mocked(useAppRuntime).mockReturnValue(runtime);
    const view = await render(<AppComposition />);
    expect(view.getByText('本地登录身份读取失败，请重试')).toBeTruthy();
    const retryButton = view.getByRole('button', { name: '重试启动' });
    expect(SplashScreen.hide).not.toHaveBeenCalled();
    await fireEvent(view.getByTestId('startup-recovery'), 'layout');
    expect(SplashScreen.hide).toHaveBeenCalledTimes(1);
    expect(phases).not.toContain('page-ready');
    expect(globalThis.requestIdleCallback).not.toHaveBeenCalled();
    await fireEvent.press(retryButton);
    expect(retry).toHaveBeenCalledTimes(1);
    jest.mocked(useAppRuntime).mockReturnValue({ ...runtime, startupRecovery: null });
    await view.rerender(<AppComposition />);
    expect(view.queryByRole('button', { name: '重试启动' })).toBeNull();
    expect(view.getByRole('status').props.accessibilityState).toEqual({ busy: true });
  });

  it('exposes a static accessible status while the startup gate is pending', async () => {
    const runtime = startupRuntime('账号 WebView 已阻止');
    const onInteraction = runtime.onUserInteraction;
    jest.mocked(useAppRuntime).mockReturnValue(runtime);

    const view = await render(<AppComposition />);

    expectNoTexts(view, '阅坛', '正在启动');
    expect(view.getByRole('status').props).toMatchObject({
      accessibilityLabel: '阅坛正在启动',
      accessibilityLiveRegion: 'polite',
      accessibilityState: { busy: true }
    });
    expect(view.getByText('账号 WebView 已阻止')).toBeTruthy();
    const [icon] = view.root?.queryAll((instance) => instance.type === 'Image') || [];
    expect(icon.props.source).toEqual({ uri: 'reader_app_icon' });
    expect(view.root?.queryAll((instance) => instance.type === 'ActivityIndicator')).toHaveLength(0);
    expectNoCalls({ hide: SplashScreen.hide, onInteraction });
    await fireEvent(view.getByText('账号 WebView 已阻止'), 'touchStart');
    await fireEvent(view.getByText('账号 WebView 已阻止'), 'touchMove');
    expect(onInteraction).toHaveBeenCalledTimes(2);
  });

  it.each(['navigation-first', 'layout-first'])(
    'hides once after both navigation and the page layout: %s',
    async (order) => {
      const phases: StartupPhase[] = [];
      setStartupTimingRecorder((phase) => phases.push(phase));
      const navigationReady = jest.fn(() => expect(SplashScreen.hide).not.toHaveBeenCalled());
      const hook = await renderHook(() => useAppStartupRuntime(navigationReady, () => 'feed'));
      await act(async () => {
        if (order === 'navigation-first') hook.result.current.onReady();
        else hook.result.current.onLayout('feed');
      });
      expect(SplashScreen.hide).not.toHaveBeenCalled();
      await act(async () => {
        if (order === 'navigation-first') hook.result.current.onLayout('feed');
        else hook.result.current.onReady();
      });
      expectCalledOnce({ navigationReady, hide: SplashScreen.hide });
      await act(async () => hook.result.current.onLayout('feed'));
      await act(async () => hook.result.current.onReady());
      expect(SplashScreen.hide).toHaveBeenCalledTimes(1);
      expect(phases.filter((phase) => phase === 'page-ready')).toHaveLength(1);
      expect(phases.filter((phase) => phase === 'splash-hidden')).toHaveLength(1);
    }
  );

  it('keeps page readiness usable when the native splash API fails', async () => {
    const phases: StartupPhase[] = [];
    setStartupTimingRecorder((phase) => phases.push(phase));
    jest.mocked(SplashScreen.hide).mockImplementationOnce(() => {
      throw new Error('No activity');
    });
    const hook = await renderHook(() => useAppStartupRuntime(undefined, () => 'feed'));
    await act(async () => {
      hook.result.current.onLayout('feed');
      expect(() => hook.result.current.onReady()).not.toThrow();
    });
    expectCalledOnce({ hide: SplashScreen.hide, requestIdleCallback: globalThis.requestIdleCallback });
    expect(phases.filter((phase) => phase === 'page-ready')).toHaveLength(1);
    expect(phases).not.toContain('splash-hidden');
  });
});
