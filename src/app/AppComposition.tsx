import { Image, StatusBar, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { ForumSessionEpochProvider } from '@/platform/media/mediaSessionEpoch';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { StartupPageLayoutProvider } from '@/ui/navigation/startupPageLayout';
import { AppRoutes } from './AppRoutes';
import { useAppRuntime } from './useAppRuntime';
import { ForumCatalogRoutes } from './ForumCatalogRoutes';
import { useAppStartupRuntime } from './useAppStartupRuntime';
import { useCallback, type ComponentProps, type ReactNode } from 'react';
import { PortalHost, PortalProvider } from '@gorhom/portal';

export function AppExitHint({
  bottom,
  styles
}: {
  bottom: number;
  styles: ReturnType<typeof useAppRuntime>['appStyles'];
}) {
  return (
    <View pointerEvents="none" style={[styles.exitHint, { bottom }]}>
      <Text accessibilityLiveRegion="polite" style={styles.exitHintText}>
        再返回一次即可退出阅坛
      </Text>
    </View>
  );
}

export function AppFrame({
  children,
  accountHost,
  exitHintBottom,
  styles,
  dark,
  onUserInteraction
}: {
  children: ReactNode;
  accountHost?: ReactNode;
  exitHintBottom?: number;
  styles: ReturnType<typeof useAppRuntime>['appStyles'];
  dark: boolean;
  onUserInteraction?: () => void;
}) {
  return (
    <GestureHandlerRootView style={styles.screen} onTouchStart={onUserInteraction} onTouchMove={onUserInteraction}>
      <SafeAreaProvider>
        <KeyboardProvider statusBarTranslucent navigationBarTranslucent preload={false}>
          <SafeAreaView edges={['left', 'right']} style={styles.screen}>
            <PortalProvider shouldAddRootHost={false}>
              <StatusBar barStyle={dark ? 'light-content' : 'dark-content'} />
              <View pointerEvents="none" style={styles.statusBarScrim} />
              {children}
              <PortalHost name="root" />
              {exitHintBottom !== undefined ? <AppExitHint bottom={exitHintBottom} styles={styles} /> : null}
              {accountHost}
              <AppDialogHost />
            </PortalProvider>
          </SafeAreaView>
        </KeyboardProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

export function AppComposition() {
  const runtime = useAppRuntime();
  const startup = useAppStartupRuntime(runtime.routes?.onReady);
  const publishScreen = runtime.routes?.onScreenChange;
  const onRouteChange = startup.onRouteChange;
  const onScreenChange = useCallback<ComponentProps<typeof AppRoutes>['onScreenChange']>(
    (screen, routeKey) => {
      publishScreen?.(screen, routeKey);
      onRouteChange();
    },
    [onRouteChange, publishScreen]
  );
  const renderRoutes = useCallback(
    (routes: ComponentProps<typeof AppRoutes>) => (
      <StartupPageLayoutProvider value={startup.onLayout}>
        <AppRoutes {...routes} onReady={startup.onReady} onScreenChange={onScreenChange} />
      </StartupPageLayoutProvider>
    ),
    [startup.onLayout, startup.onReady, onScreenChange]
  );
  return (
    <ReaderStyleProvider value={runtime.readerStyleContext}>
      <ForumSessionEpochProvider
        sessionEpochs={runtime.sessionEpochs}
        readLanes={runtime.mediaReadLanes}
        transportIdentity={runtime.mediaTransportIdentity}
      >
        <AppFrame
          styles={runtime.appStyles}
          dark={runtime.theme.dark}
          onUserInteraction={runtime.onUserInteraction}
          accountHost={runtime.accountHost}
          exitHintBottom={runtime.exitHintBottom}
        >
          <ForumCatalogRoutes options={runtime.forumCatalog} routes={runtime.routes}>
            {renderRoutes}
          </ForumCatalogRoutes>
          {runtime.routes ? null : runtime.startupRecovery ? (
            <View
              testID="startup-recovery"
              accessibilityLiveRegion="assertive"
              style={[runtime.appStyles.bootstrap, runtime.appStyles.screen]}
              onLayout={startup.onRecoveryLayout}
            >
              {runtime.startupRecovery}
            </View>
          ) : (
            <View
              accessible
              accessibilityLabel="阅坛正在启动"
              accessibilityLiveRegion="polite"
              accessibilityState={{ busy: true }}
              role="status"
              style={runtime.appStyles.bootstrap}
            >
              <Image
                accessible={false}
                source={startup.iconSource}
                resizeMode="contain"
                style={runtime.appStyles.bootstrapIcon}
              />
            </View>
          )}
        </AppFrame>
      </ForumSessionEpochProvider>
    </ReaderStyleProvider>
  );
}
