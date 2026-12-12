import { useSyncExternalStore, type ReactNode } from 'react';
import { Dimensions, PixelRatio, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { ActivityIndicator, List } from 'react-native-paper';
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
import {
  createUiFontSizer,
  readerRadii,
  type ReaderStyleSettings,
  fontFamilyValue,
  type ReaderTheme
} from '@/ui/theme/tokens';

function createExpandableStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  const fontSize = createUiFontSizer(settings);
  return StyleSheet.create({
    group: {
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderRadius: readerRadii.surface,
      borderWidth: 0,
      paddingHorizontal: 14,
      paddingVertical: 12
    },
    groupList: {
      backgroundColor: 'transparent',
      borderRadius: 0,
      paddingHorizontal: 0,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    menuButton: {
      alignItems: 'center',
      paddingVertical: 10,
      paddingLeft: 0,
      paddingRight: 0,
      justifyContent: 'center',
      minHeight: 60,
      borderRadius: readerRadii.control
    },
    nestedButton: { minHeight: 48, paddingVertical: 6 },
    menuIcon: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 32,
      height: 32,
      borderRadius: 9,
      backgroundColor: theme.primarySoft
    },
    quietMenuIcon: { width: 20, height: 20, backgroundColor: 'transparent' },
    active: { color: theme.dark ? theme.primary : theme.primaryStrong },
    quietRow: { gap: 12 },
    quietTitle: { flexShrink: 0, maxWidth: '60%' },
    quietChevron: { width: 18, height: 18, opacity: 1 },
    quietTrailing: { flexShrink: 1, maxWidth: '75%', marginLeft: 'auto' },
    quietBody: { paddingTop: 0, paddingBottom: 4 },
    menuLabel: {
      color: theme.ink,
      fontFamily,
      fontSize: fontSize(15),
      lineHeight: fontSize(20),
      includeFontPadding: false,
      fontWeight: '500'
    },
    menuChevron: { alignItems: 'center', justifyContent: 'center', width: 24, height: 24, opacity: 0.6 },
    trailing: { flexDirection: 'row', alignItems: 'center', gap: 6, maxWidth: '52%' },
    trailingValue: { flexShrink: 1, textAlign: 'right' },
    row: { marginVertical: 0, alignItems: 'center', gap: 10 },
    content: { paddingLeft: 0, paddingVertical: 0, minWidth: 0 },
    body: { gap: 10, paddingTop: 8 },
    meta: {
      color: theme.muted,
      fontFamily,
      fontSize: fontSize(12),
      lineHeight: fontSize(17),
      includeFontPadding: false
    },
    panelTitle: {
      color: theme.ink,
      fontFamily,
      fontSize: fontSize(15),
      lineHeight: fontSize(20),
      includeFontPadding: false,
      fontWeight: '600'
    },
    disabled: { opacity: 0.45 }
  });
}

const DISCLOSURE_TIMING = { duration: 200, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System };
const contentStyles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  measured: { position: 'absolute', width: '100%' }
});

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
  nested = false,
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
  nested?: boolean;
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
  const inlineValue = Boolean(value) && !nested && !valueBelow && systemFontScale * settings.uiFontScale <= 1.25;
  const Icon = icon;
  const active = quiet && expanded;
  const elementColor = active ? styles.active.color : nested ? theme.primary : theme.muted;
  const isDisabled = disabled || busy;
  return (
    <List.Item
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: isDisabled, expanded, busy }}
      disabled={isDisabled}
      style={[styles.menuButton, nested && styles.nestedButton, isDisabled && styles.disabled]}
      containerStyle={[styles.row, quiet && styles.quietRow]}
      contentStyle={[styles.content, quiet && inlineValue && styles.quietTitle]}
      title={label}
      titleStyle={[prominent ? styles.panelTitle : styles.menuLabel, (active || nested) && { color: elementColor }]}
      titleNumberOfLines={0}
      description={inlineValue ? undefined : value || undefined}
      descriptionStyle={styles.meta}
      descriptionNumberOfLines={valueBelow ? 0 : 2}
      left={
        nested || !Icon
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
              <ActivityIndicator size={16} color={theme.primary} accessible={false} />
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
