import { useSyncExternalStore, type ReactNode } from 'react';
import { Dimensions, PixelRatio, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { BusyIndicator } from './BusyIndicator';
import { List } from 'react-native-paper';
import { ChevronDown, ChevronRight, type LucideIcon } from 'lucide-react-native';
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming
} from 'react-native-reanimated';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createExpandableStyles, expandableContentStyles as contentStyles } from './styles';

const DISCLOSURE_TIMING = { duration: 200, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System };
export function ExpandableContent({
  children,
  expanded,
  fade = true,
  style
}: {
  children: ReactNode;
  expanded: boolean;
  fade?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const height = useSharedValue(0);
  const progress = useDerivedValue(() => withTiming(expanded ? 1 : 0, DISCLOSURE_TIMING));
  const animatedStyle = useAnimatedStyle(() => ({
    height: height.value * progress.value,
    opacity: fade ? progress.value : 1
  }));
  return (
    <Animated.View
      accessibilityElementsHidden={!expanded}
      importantForAccessibility={expanded ? 'auto' : 'no-hide-descendants'}
      pointerEvents={expanded ? 'auto' : 'none'}
      style={[contentStyles.clip, animatedStyle]}
    >
      <View
        onLayout={(event) => {
          height.set(event.nativeEvent.layout.height);
        }}
        style={[contentStyles.measured, style]}
      >
        {children}
      </View>
    </Animated.View>
  );
}

export function DisclosureChevron({ expanded, color, size = 18 }: { expanded: boolean; color: string; size?: number }) {
  const animatedStyle = useAnimatedStyle(
    () => ({ transform: [{ rotate: withTiming(expanded ? '180deg' : '0deg', DISCLOSURE_TIMING) }] }),
    [expanded]
  );
  return (
    <Animated.View accessible={false} importantForAccessibility="no-hide-descendants" style={animatedStyle}>
      <ChevronDown size={size} color={color} strokeWidth={1.8} />
    </Animated.View>
  );
}

function subscribeSystemFontScale(onStoreChange: () => void) {
  const subscription = Dimensions.addEventListener('change', onStoreChange);
  return () => {
    subscription.remove();
  };
}

export function MenuButton({
  accessibilityLabel,
  busy = false,
  disabled = false,
  icon,
  label,
  prominent = false,
  quiet = false,
  testID,
  value = '',
  valueBelow = false,
  expanded,
  onPress
}: {
  accessibilityLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  icon?: LucideIcon;
  label: string;
  prominent?: boolean;
  quiet?: boolean;
  testID?: string;
  value?: string;
  valueBelow?: boolean;
  expanded?: boolean;
  onPress: () => void;
}) {
  const systemFontScale = useSyncExternalStore(
    subscribeSystemFontScale,
    PixelRatio.getFontScale,
    PixelRatio.getFontScale
  );
  const { styles, theme, settings } = useReaderThemeStyles(createExpandableStyles);
  const inlineValue = Boolean(value) && !valueBelow && systemFontScale * settings.uiFontScale <= 1.25;
  const Icon = icon;
  const active = quiet && expanded;
  const elementColor = active ? styles.active.color : theme.muted;
  const isDisabled = disabled || busy;
  return (
    <List.Item
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: isDisabled, expanded, busy }}
      disabled={isDisabled}
      style={[styles.menuButton, isDisabled && styles.disabled]}
      containerStyle={[styles.row, quiet && styles.quietRow]}
      contentStyle={[styles.content, quiet && inlineValue && styles.quietTitle]}
      title={label}
      titleStyle={[prominent ? styles.panelTitle : styles.menuLabel, active && { color: elementColor }]}
      titleNumberOfLines={0}
      description={inlineValue ? undefined : value || undefined}
      descriptionStyle={styles.meta}
      descriptionNumberOfLines={valueBelow ? 0 : 2}
      left={
        !Icon
          ? undefined
          : () => (
              <View style={[styles.menuIcon, quiet && styles.quietMenuIcon]}>
                <Icon
                  size={quiet ? 20 : 19}
                  color={quiet ? elementColor : theme.primary}
                  strokeWidth={1.8}
                  accessible={false}
                />
              </View>
            )
      }
      right={() => (
        <View style={[styles.trailing, quiet && styles.quietTrailing]}>
          {inlineValue ? (
            <Text numberOfLines={2} style={[styles.meta, styles.trailingValue]}>
              {value}
            </Text>
          ) : null}
          <View style={[styles.menuChevron, quiet && styles.quietChevron]}>
            {busy ? (
              <BusyIndicator size={16} color={theme.primary} accessible={false} />
            ) : expanded === undefined ? (
              <ChevronRight size={18} color={elementColor} strokeWidth={1.8} accessible={false} />
            ) : (
              <DisclosureChevron expanded={expanded} color={elementColor} />
            )}
          </View>
        </View>
      )}
      onPress={onPress}
    />
  );
}

export function ExpandablePanel({
  children,
  expanded,
  fadeContent,
  icon,
  meta,
  quiet = false,
  testID,
  title,
  onExpandedChange
}: {
  children: ReactNode;
  expanded: boolean;
  fadeContent?: boolean;
  icon?: LucideIcon;
  meta?: string;
  quiet?: boolean;
  testID?: string;
  title: string;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const { styles } = useReaderThemeStyles(createExpandableStyles);

  return (
    <View style={quiet ? styles.groupList : styles.group}>
      <MenuButton
        testID={testID}
        accessibilityLabel={expanded ? `收起${title}` : `展开${title}`}
        expanded={expanded}
        icon={icon}
        label={title}
        quiet={quiet}
        prominent={!quiet}
        value={meta}
        onPress={() => onExpandedChange(!expanded)}
      />
      <ExpandableContent expanded={expanded} fade={fadeContent} style={[styles.body, quiet && styles.quietBody]}>
        {children}
      </ExpandableContent>
    </View>
  );
}
