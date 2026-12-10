import { useEffect, useRef, type ComponentRef } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { LucideIcon } from 'lucide-react-native';
import { TouchableRipple } from 'react-native-paper';
import { ScrollView } from 'react-native-gesture-handler';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createUiFontSizer,
  readerRadii,
  type ReaderStyleSettings,
  fontFamilyValue,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';
import { TOUCH_HIT_SLOP } from './touchTarget';

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  const fontSize = createUiFontSizer(settings);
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
      fontFamily,
      fontSize: fontSize(11),
      lineHeight: fontSize(16),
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
      color: theme.muted,
      fontFamily,
      ...textSizeStyle(fontSize(13), fontSize(18)),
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
      fontFamily,
      fontSize: fontSize(12),
      lineHeight: fontSize(16),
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
      fontFamily,
      fontSize: fontSize(13),
      lineHeight: fontSize(18),
      includeFontPadding: false,
      fontWeight: '500',
      textAlign: 'center'
    },
    tabTextActive: { color: selectedColor, fontWeight: '600' },
    settingGroup: { gap: 7 },
    panelTitle: { color: theme.ink, fontFamily, ...textSizeStyle(fontSize(15)), fontWeight: '600' }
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
  onChange
}: {
  title: string;
  items: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  const { styles } = useReaderThemeStyles(createStyles);
  return (
    <View style={styles.settingGroup}>
      <Text style={styles.panelTitle}>{title}</Text>
      <PillRail items={items} value={value} onChange={onChange} />
    </View>
  );
}
