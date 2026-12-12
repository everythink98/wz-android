import { useEffect, useRef, type ComponentRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { LucideIcon } from 'lucide-react-native';
import { TouchableRipple } from 'react-native-paper';
import { ScrollView } from 'react-native-gesture-handler';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createUiTypography, readerRadii, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';
import { TOUCH_HIT_SLOP } from './touchTarget';

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const selectedColor = theme.dark ? theme.primary : theme.primaryStrong;
  return StyleSheet.create({
    pillRail: { gap: 2, paddingRight: 0, paddingVertical: 0 },
    pill: {
      minHeight: 40,
      justifyContent: 'center',
      backgroundColor: theme.surface2,
      borderColor: 'transparent',
      borderRadius: readerRadii.control,
      borderWidth: 0,
      paddingHorizontal: 12,
      paddingVertical: 4
    },
    touchTarget: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
    subtabTarget: { paddingHorizontal: 10 },
    subtabScroll: { marginHorizontal: -10 },
    tabScroll: {
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    pillActive: {
      backgroundColor: theme.mist,
      borderColor: 'transparent'
    },
    pillText: {
      color: theme.muted,
      fontFamily: ui.fontFamily,
      fontSize: ui.size(11),
      lineHeight: ui.size(16),
      includeFontPadding: false,
      fontWeight: '500'
    },
    pillTextActive: { color: selectedColor, fontWeight: '600' },
    segmentRail: {
      flexDirection: 'row',
      gap: 3,
      padding: 3,
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.control
    },
    segmentStack: { flexDirection: 'column' },
    segmentTarget: { flex: 1, minWidth: 0, alignItems: 'stretch', borderRadius: readerRadii.content },
    stackTarget: { flex: 0, paddingVertical: 1 },
    segment: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingHorizontal: 5,
      paddingVertical: 6,
      borderRadius: readerRadii.content
    },
    stackSegment: { justifyContent: 'flex-start', paddingHorizontal: 13 },
    segmentActive: { backgroundColor: theme.surface },
    segmentText: {
      ...ui.text(theme.muted, 13, 18),
      textAlign: 'center',
      flexShrink: 1,
      fontWeight: '500'
    },
    stackText: { textAlign: 'left' },
    subtabRail: { gap: 0, paddingRight: 0, paddingVertical: 0 },
    wrappingRail: { flexDirection: 'row', flexWrap: 'wrap', paddingRight: 0, rowGap: 4 },
    subtab: {
      borderRadius: 0,
      minHeight: 34,
      justifyContent: 'center',
      backgroundColor: 'transparent',
      borderBottomColor: 'transparent',
      borderBottomWidth: 2,
      paddingHorizontal: 2,
      paddingTop: 3,
      paddingBottom: 5
    },
    subtabActive: { borderBottomColor: selectedColor },
    subtabText: {
      color: theme.muted,
      fontFamily: ui.fontFamily,
      fontSize: ui.size(12),
      lineHeight: ui.size(16),
      includeFontPadding: false,
      fontWeight: '500'
    },
    subtabTextActive: { color: selectedColor, fontWeight: '600' },
    tabRail: {
      gap: 22,
      paddingRight: 0
    },
    tab: {
      borderRadius: 0,
      minWidth: 48,
      minHeight: 48,
      justifyContent: 'center',
      borderBottomColor: 'transparent',
      borderBottomWidth: 2,
      paddingBottom: 4
    },
    compactTab: { minWidth: undefined, minHeight: 40 },
    tabActive: { borderBottomColor: selectedColor },
    tabText: {
      color: theme.muted,
      fontFamily: ui.fontFamily,
      fontSize: ui.size(13),
      lineHeight: ui.size(18),
      includeFontPadding: false,
      fontWeight: '500',
      textAlign: 'center'
    },
    tabTextActive: { color: selectedColor, fontWeight: '600' },
    settingGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      columnGap: 10,
      rowGap: 4,
      paddingVertical: 2
    },
    settingTitle: { ...ui.text(theme.ink, 14, 20), fontWeight: '500' },
    settingRail: {
      flexDirection: 'row',
      width: Math.max(174, ui.size(198)),
      maxWidth: '100%',
      marginLeft: 'auto'
    },
    settingOutline: {
      ...StyleSheet.absoluteFill,
      top: 4,
      bottom: 4,
      borderRadius: readerRadii.control,
      borderWidth: 1,
      borderColor: theme.line
    },
    settingTarget: { minHeight: 48, flex: 1, justifyContent: 'center', paddingVertical: 7, paddingHorizontal: 3 },
    settingOption: {
      minHeight: 34,
      flexDirection: 'row',
      gap: 6,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 5,
      paddingHorizontal: 2,
      borderWidth: 1,
      borderColor: 'transparent',
      overflow: 'hidden',
      borderRadius: readerRadii.control - 3
    },
    settingSelected: { backgroundColor: theme.primarySoft },
    settingText: { ...ui.text(theme.muted, 13, 19), fontWeight: '500', textAlign: 'center', flexShrink: 1 }
  });
}

export function PillRail({
  compactTabs = false,
  disabled = false,
  items,
  layout = 'scroll',
  variant = 'pills',
  value,
  resetScrollKey,
  testIDPrefix,
  onChange
}: {
  compactTabs?: boolean;
  disabled?: boolean;
  items: { value: string; label: string; icon?: LucideIcon }[];
  layout?: 'scroll' | 'wrap' | 'stack';
  variant?: 'pills' | 'tabs' | 'subtabs' | 'segments';
  value: string;
  resetScrollKey?: string | number;
  testIDPrefix?: string;
  onChange: (value: string) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const isTabs = variant === 'tabs';
  const isSubtabs = variant === 'subtabs';
  const isSegments = variant === 'segments';
  const isStacked = isSegments && layout === 'stack';
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  useEffect(() => {
    if (resetScrollKey !== undefined) scrollRef.current?.scrollTo({ x: 0, animated: false });
  }, [resetScrollKey]);
  const railStyle = isTabs ? styles.tabRail : isSubtabs ? styles.subtabRail : styles.pillRail;
  const accent = theme.dark ? theme.primary : theme.primaryStrong;
  const content = items.map((item, index) => {
    const selected = value === item.value;
    const Icon = isSegments ? item.icon : undefined;
    const itemStyle = isSegments
      ? [styles.segment, isStacked && styles.stackSegment, selected && styles.segmentActive]
      : isTabs
        ? [styles.tab, compactTabs && styles.compactTab, selected && styles.tabActive]
        : isSubtabs
          ? [styles.subtab, selected && styles.subtabActive]
          : [styles.pill, selected && styles.pillActive];
    const textStyle = isSegments
      ? [styles.segmentText, isStacked && styles.stackText, selected && styles.pillTextActive]
      : isTabs
        ? [styles.tabText, selected && styles.tabTextActive]
        : isSubtabs
          ? [styles.subtabText, selected && styles.subtabTextActive]
          : [styles.pillText, selected && styles.pillTextActive];
    return (
      <TouchableRipple
        testID={testIDPrefix ? `${testIDPrefix}-${item.value}` : undefined}
        hitSlop={TOUCH_HIT_SLOP}
        key={index}
        accessibilityLabel={`${item.label}${selected ? '，已选择' : ''}`}
        accessibilityRole="button"
        accessibilityState={{ disabled, selected }}
        disabled={disabled}
        style={[
          styles.touchTarget,
          isSubtabs && styles.subtabTarget,
          isSegments && styles.segmentTarget,
          isStacked && styles.stackTarget
        ]}
        onPress={() => onChange(item.value)}
      >
        <View testID={testIDPrefix ? `${testIDPrefix}-${item.value}-container` : undefined} style={itemStyle}>
          {Icon ? (
            <Icon size={16} color={selected ? accent : theme.muted} strokeWidth={1.8} accessible={false} />
          ) : null}
          <Text style={textStyle}>{item.label}</Text>
        </View>
      </TouchableRipple>
    );
  });
  if (isSegments)
    return (
      <View
        testID={testIDPrefix ? `${testIDPrefix}-rail` : undefined}
        style={[styles.segmentRail, isStacked && styles.segmentStack]}
      >
        {content}
      </View>
    );
  if (layout === 'wrap')
    return (
      <View style={[railStyle, styles.wrappingRail, isSubtabs && styles.subtabScroll, isTabs && styles.tabScroll]}>
        {content}
      </View>
    );
  return (
    <ScrollView
      overScrollMode="never"
      ref={scrollRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      fadingEdgeLength={0}
      contentContainerStyle={railStyle}
      style={[isSubtabs && styles.subtabScroll, isTabs && styles.tabScroll]}
    >
      {content}
    </ScrollView>
  );
}

export function SettingRail({
  title,
  items,
  value,
  disabled = false,
  onChange
}: {
  title: string;
  items: readonly { value: string; label: string; icon?: LucideIcon }[];
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  return (
    <View style={styles.settingGroup}>
      <Text style={styles.settingTitle}>{title}</Text>
      <View style={styles.settingRail}>
        <View pointerEvents="none" style={styles.settingOutline} />
        {items.map(({ label, value: option, icon: Icon }) => {
          const checked = value === option;
          return (
            <Pressable
              key={option}
              accessibilityRole="radio"
              accessibilityLabel={`${title}，${label}`}
              accessibilityState={{ checked, disabled }}
              disabled={disabled}
              style={styles.settingTarget}
              onPress={() => {
                if (!checked) onChange(option);
              }}
            >
              {({ pressed }) => (
                <View style={[styles.settingOption, (checked || pressed) && styles.settingSelected]}>
                  {Icon ? (
                    <Icon
                      accessible={false}
                      size={16}
                      strokeWidth={1.8}
                      color={checked ? styles.pillTextActive.color : theme.muted}
                    />
                  ) : null}
                  <Text style={[styles.settingText, checked && styles.pillTextActive]}>{label}</Text>
                </View>
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
