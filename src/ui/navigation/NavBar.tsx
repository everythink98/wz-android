import type { BottomTabBarButtonProps } from '@react-navigation/bottom-tabs';
import { Pressable, Text, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { Bell, Home, UserRound, Search, type LucideIcon } from 'lucide-react-native';
import type { MainTabParamList } from './appRouteTypes';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createNavBarStyles } from './styles';

export const tabNavItems = {
  feed: { label: '首页', icon: Home, freezeOnBlur: false, ownBackdrop: true },
  search: { label: '搜索', icon: Search, freezeOnBlur: false, ownBackdrop: false },
  notifications: { label: '消息', icon: Bell, freezeOnBlur: true, ownBackdrop: false },
  more: { label: '我的', icon: UserRound, freezeOnBlur: true, ownBackdrop: true }
} satisfies Record<
  keyof MainTabParamList,
  { label: string; icon: LucideIcon; freezeOnBlur: boolean; ownBackdrop: boolean }
>;

const tabIconSize = 24;

function TabBarIcon({ focused, icon, showBadge = false }: { focused: boolean; icon: LucideIcon; showBadge?: boolean }) {
  const { styles, theme } = useReaderThemeStyles(createNavBarStyles);
  const Icon = icon;
  const color = focused ? styles.navTextActive.color : theme.muted;
  return (
    <View style={styles.navIconWrap}>
      <Icon size={tabIconSize} color={color} strokeWidth={focused ? 2.2 : 1.7} accessible={false} />
      {showBadge ? <View testID="tab-badge" style={styles.navBadge} /> : null}
    </View>
  );
}

function TabBarLabel({ focused, label }: { focused: boolean; label: string }) {
  const { styles } = useReaderThemeStyles(createNavBarStyles);
  return (
    <Text numberOfLines={1} style={[styles.navText, focused && styles.navTextActive]}>
      {label}
    </Text>
  );
}

export function MainTabButton(
  props: BottomTabBarButtonProps & { item: (typeof tabNavItems)[keyof MainTabParamList]; showBadge: boolean }
) {
  const focused = props['aria-selected'] === true;
  const scale = useSharedValue(1);
  const iconStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  return (
    <Pressable
      role={props.role}
      aria-label={props['aria-label']}
      aria-selected={props['aria-selected']}
      accessibilityLargeContentTitle={props.accessibilityLargeContentTitle}
      accessibilityShowsLargeContentViewer={props.accessibilityShowsLargeContentViewer}
      disabled={props.disabled}
      style={props.style}
      onPressIn={() => scale.set(withTiming(21 / tabIconSize, { duration: 100 }))}
      onPressOut={() => scale.set(withTiming(1, { duration: 150 }))}
      testID={props.testID}
      onLongPress={props.onLongPress}
      onPress={props.onPress}
    >
      <Animated.View style={[tabIconFrame, iconStyle]}>
        <TabBarIcon focused={focused} icon={props.item.icon} showBadge={props.showBadge} />
      </Animated.View>
      <TabBarLabel focused={focused} label={props.item.label} />
    </Pressable>
  );
}

const tabIconFrame = { width: 31, height: 28, alignItems: 'center', justifyContent: 'center' } as const;
