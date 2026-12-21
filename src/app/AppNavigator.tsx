import type { AppStyles } from './styles';
import {
  forwardRef,
  memo,
  useContext,
  type ComponentPropsWithoutRef,
  type ComponentRef,
  type ComponentType,
  type ReactNode
} from 'react';
import { HeaderHeightContext } from '@react-navigation/elements';
import {
  Platform,
  requireNativeComponent,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ViewProps
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import {
  NavigationContainer,
  type CompositeScreenProps,
  type EventArg,
  type NavigationAction,
  type Theme
} from '@react-navigation/native';
import { createBottomTabNavigator, type BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator, type NativeStackScreenProps } from '@react-navigation/native-stack';
import { InnerScreen, ScreenContext } from 'react-native-screens';
import NativeScreens from 'react-native-screens/src/fabric/NativeScreensModule';
import DelayedFreeze from 'react-native-screens/src/components/helpers/DelayedFreeze';
import { MainTabButton, tabNavItems } from '@/ui/navigation/NavBar';
import { IconButton } from '@/ui/controls/ButtonControls';
import { goBackFromFocusedRoute } from '@/ui/navigation/appRouteActions';
import { NavigationBackdropProvider, NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import type { ReaderTheme } from '@/ui/theme/tokens';
import type { Screen } from '@/ui/navigation/types';
import type { MainTabParamList, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { currentAppRoute, navigationRef } from './appNavigation';
import { ChevronLeft, Settings } from 'lucide-react-native';
import { moreBadgeAccessibilityLabel, type MoreBadgeState } from '@/ui/navigation/moreBadge';

const Stack = createNativeStackNavigator<RootStackParamList>();
const Tab = createBottomTabNavigator<MainTabParamList>();
const MIN_TAB_BAR_BOTTOM_PADDING = 8;
const RetainedTabScene = requireNativeComponent<ViewProps & { sceneState?: 'active' | 'retained' | 'hidden' }>(
  'WzRetainedTabScene'
);
const MainTabScreen = forwardRef<ComponentRef<typeof InnerScreen>, ComponentPropsWithoutRef<typeof InnerScreen>>(
  function MainTabScreen(props, ref) {
    if (Platform.OS !== 'android' || props.enabled !== false || typeof props.activityState !== 'number') {
      return <InnerScreen {...props} ref={ref} />;
    }
    const inactive = props.activityState === 0;
    const sceneState = !inactive ? 'active' : props.freezeOnBlur ? 'hidden' : 'retained';
    return (
      <RetainedTabScene
        ref={ref}
        style={props.style}
        sceneState={sceneState}
        pointerEvents={inactive ? 'none' : props.pointerEvents}
        importantForAccessibility={inactive ? 'no-hide-descendants' : 'auto'}
      >
        {props.freezeOnBlur ? (
          <DelayedFreeze freeze={props.shouldFreeze ?? inactive}>{props.children}</DelayedFreeze>
        ) : (
          props.children
        )}
      </RetainedTabScene>
    );
  }
);
export type RouteLoaders = {
  [Name in Exclude<keyof MainTabParamList, 'feed'>]: () => ComponentType<
    CompositeScreenProps<BottomTabScreenProps<MainTabParamList, Name>, NativeStackScreenProps<RootStackParamList>>
  >;
} & {
  [Name in Exclude<keyof RootStackParamList, 'MainTabs'>]: () => ComponentType<
    NativeStackScreenProps<RootStackParamList, Name>
  >;
};

function RouteBackdrop({ children }: { children: ReactNode }) {
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
  return (
    <NavigationBackdropTarget active topInset={headerHeight}>
      {children}
    </NavigationBackdropTarget>
  );
}

type MainTabsProps = {
  moreBadgeState: MoreBadgeState;
  FeedRouteComponent: ComponentType;
  loaders: RouteLoaders;
  styles: AppStyles;
  onBottomTabBarLayout?: (event: LayoutChangeEvent) => void;
};

function MainTabsHost({ moreBadgeState, FeedRouteComponent, loaders, styles, onBottomTabBarLayout }: MainTabsProps) {
  const bottom = useContext(SafeAreaInsetsContext)?.bottom;
  const { scale } = useWindowDimensions();
  // Fractional pixel insets can leave a dead pixel between adjacent buttons.
  const tabBarStyle = [styles.nav, { paddingHorizontal: Math.round(10 * scale) / scale }];
  return (
    <NavigationBackdropProvider>
      <Tab.Navigator
        initialRouteName="feed"
        detachInactiveScreens={false}
        safeAreaInsets={bottom === undefined ? undefined : { bottom: Math.max(bottom, MIN_TAB_BAR_BOTTOM_PADDING) }}
        screenLayout={({ children, route }) =>
          route.name === 'feed' || route.name === 'more' ? children : <RouteBackdrop>{children}</RouteBackdrop>
        }
        screenOptions={({ route }) => {
          const item = tabNavItems.find((entry) => entry.value === route.name) || tabNavItems[0];
          const showBadge =
            item.value === 'more'
              ? moreBadgeState === 'update' || moreBadgeState === 'both'
              : item.value === 'notifications' && (moreBadgeState === 'messages' || moreBadgeState === 'both');
          return {
            freezeOnBlur: route.name !== 'feed' && route.name !== 'search',
            headerShown: false,
            headerTitleStyle: styles.headerTitle,
            headerTitleAllowFontScaling: true,
            tabBarLabelPosition: 'below-icon',
            tabBarLabel: undefined,
            tabBarStyle,
            tabBarBackground: () => (
              <View style={StyleSheet.absoluteFill} onLayout={onBottomTabBarLayout}>
                <NavigationGlass cropToViewport pauseWhenHidden />
              </View>
            ),
            tabBarItemStyle: styles.navItem,
            tabBarButton: (props) => <MainTabButton {...props} item={item} showBadge={showBadge} />,
            tabBarButtonTestID: `main-tab-${item.value}`,
            tabBarAccessibilityLabel:
              item.value === 'more'
                ? moreBadgeAccessibilityLabel(moreBadgeState)
                : item.value === 'notifications' && (moreBadgeState === 'messages' || moreBadgeState === 'both')
                  ? '消息，有新消息'
                  : item.label,
            tabBarIcon: undefined
          };
        }}
      >
        <Tab.Screen name="feed" component={FeedRouteComponent} options={{ title: '首页' }} />
        <Tab.Screen name="search" getComponent={loaders.search} options={{ title: '搜索' }} />
        <Tab.Screen
          name="notifications"
          getComponent={loaders.notifications}
          options={({ navigation }) => ({
            headerShown: true,
            headerShadowVisible: false,
            title: '消息',
            headerRight: () => (
              <IconButton
                icon={Settings}
                iconOnly
                label="消息通知设置"
                onPress={() => {
                  if (navigation.isFocused()) navigation.getParent()?.navigate('NotificationSettings');
                }}
              />
            )
          })}
        />
        <Tab.Screen name="more" getComponent={loaders.more} options={{ title: '我的' }} />
      </Tab.Navigator>
    </NavigationBackdropProvider>
  );
}

function handleTopicBack(event: EventArg<'beforeRemove', true, { action: NavigationAction }>) {
  const {
    target: topicKey,
    data: { action }
  } = event;
  if (Platform.OS !== 'android' || !topicKey || (action.type !== 'GO_BACK' && action.type !== 'POP')) return;
  // The router publishes its result after all removal listeners run. A selection,
  // dialog or composer may consume Back. Only animate an accepted return to Feed.
  queueMicrotask(() => {
    if (event.defaultPrevented || !navigationRef.isReady()) return;
    const routes = navigationRef.getRootState()?.routes;
    const root = routes?.length === 1 ? routes[0] : undefined;
    if (root?.name === 'MainTabs' && navigationRef.getCurrentRoute()?.name === 'feed') {
      NativeScreens?.startRetainedFeedReturn?.(topicKey, root.key);
    }
  });
}

export const AppNavigator = memo(function AppNavigator({
  navigationTheme,
  styles,
  theme,
  onReady,
  onScreenChange,
  ...tabs
}: MainTabsProps & {
  navigationTheme: Theme;
  theme: ReaderTheme;
  onReady: () => void;
  onScreenChange: (screen: Screen, routeKey: string) => void;
}) {
  const { loaders } = tabs;
  const publishCurrentScreen = () => {
    const route = currentAppRoute();
    onScreenChange(route.screen, route.routeKey);
  };
  return (
    <NavigationBackdropProvider>
      <NavigationContainer
        ref={navigationRef}
        theme={navigationTheme}
        onReady={() => {
          publishCurrentScreen();
          onReady();
        }}
        onStateChange={publishCurrentScreen}
      >
        <Stack.Navigator
          screenLayout={({ children, route }) =>
            route.name === 'MainTabs' ||
            route.name === 'Topic' ||
            route.name === 'User' ||
            route.name === 'TopicComposer' ? (
              children
            ) : (
              <RouteBackdrop>{children}</RouteBackdrop>
            )
          }
          screenOptions={({ navigation }) => ({
            headerShown: false,
            headerShadowVisible: false,
            headerTitleStyle: styles.headerTitle,
            headerLeft: ({ canGoBack }) =>
              canGoBack ? (
                <IconButton
                  icon={ChevronLeft}
                  iconOnly
                  iconSize={24}
                  label="返回"
                  onPress={() => goBackFromFocusedRoute(navigation)}
                />
              ) : null,
            animation: 'slide_from_right',
            freezeOnBlur: true,
            contentStyle: { backgroundColor: theme.background }
          })}
        >
          <Stack.Screen name="MainTabs">
            {() => (
              <ScreenContext.Provider value={MainTabScreen}>
                <MainTabsHost {...tabs} styles={styles} />
              </ScreenContext.Provider>
            )}
          </Stack.Screen>
          <Stack.Screen name="Topic" getComponent={loaders.Topic} listeners={{ beforeRemove: handleTopicBack }} />
          <Stack.Screen name="TopicComposer" getComponent={loaders.TopicComposer} />
          <Stack.Screen name="Library" getComponent={loaders.Library} options={{ headerShown: true, title: '收藏' }} />
          <Stack.Screen
            name="NotificationDetail"
            getComponent={loaders.NotificationDetail}
            options={{ headerShown: true, title: '消息详情' }}
          />
          <Stack.Screen
            name="NotificationSettings"
            getComponent={loaders.NotificationSettings}
            options={{ headerShown: true, title: '消息通知设置' }}
          />
          <Stack.Screen
            name="ReadingSettings"
            getComponent={loaders.ReadingSettings}
            options={{ headerShown: true, title: '阅读设置' }}
          />
          <Stack.Screen
            name="NetworkSettings"
            getComponent={loaders.NetworkSettings}
            options={({ route }) => ({
              headerShown: route.params?.page !== 'proxies',
              title: route.params?.page === 'log' ? '网络日志' : '网络设置'
            })}
          />
          <Stack.Screen name="User" getComponent={loaders.User} />
          <Stack.Screen
            name="NodeSeekCredits"
            getComponent={loaders.NodeSeekCredits}
            options={{ headerShown: true, title: '鸡腿流水' }}
          />
          <Stack.Screen
            name="LinuxDoCredit"
            getComponent={loaders.LinuxDoCredit}
            options={{ headerShown: true, title: 'LDC 收支明细' }}
          />
          <Stack.Screen
            name="LinuxDoStore"
            getComponent={loaders.LinuxDoStore}
            options={{ headerShown: false, freezeOnBlur: false }}
          />
        </Stack.Navigator>
      </NavigationContainer>
    </NavigationBackdropProvider>
  );
});
