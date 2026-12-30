import { useEffect, useRef, type ComponentRef } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { LucideIcon } from 'lucide-react-native';
import { TouchableRipple } from 'react-native-paper';
import { ScrollView } from 'react-native-gesture-handler';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { TOUCH_HIT_SLOP } from './touchTarget';
import { createSelectionControlsStyles } from './styles';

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
  const { styles, theme } = useReaderThemeStyles(createSelectionControlsStyles);
  const isTabs = variant === 'tabs';
  const isSubtabs = variant === 'subtabs';
  const isSegments = variant === 'segments';
  const isStacked = isSegments && layout === 'stack';
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  useEffect(() => {
    if (resetScrollKey !== undefined) scrollRef.current?.scrollTo({ x: 0, animated: false });
  }, [resetScrollKey]);
  const railStyle = isTabs ? styles.tabRail : isSubtabs ? styles.subtabRail : styles.pillRail;
  const content = items.map((item, index) => {
    const selected = value === item.value;
    const Icon = isSegments ? item.icon : undefined;
    const itemStyle = isSegments
      ? [styles.segment, isStacked && styles.stackSegment, selected && styles.segmentActive]
      : isTabs
        ? [styles.tab, compactTabs && styles.compactTab, selected && styles.underlineActive]
        : isSubtabs
          ? [styles.subtab, selected && styles.underlineActive]
          : [styles.pill, selected && styles.pillActive];
    const textStyle = [
      isSegments ? styles.segmentText : isTabs ? styles.tabText : isSubtabs ? styles.subtabText : styles.pillText,
      isStacked && styles.stackText,
      selected && styles.pillTextActive
    ];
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
            <Icon size={16} color={selected ? theme.accent : theme.muted} strokeWidth={1.8} accessible={false} />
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
  outlined = true,
  disabled = false,
  onChange
}: {
  title: string;
  items: readonly { value: string; label: string; icon?: LucideIcon }[];
  value: string;
  outlined?: boolean;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createSelectionControlsStyles);
  return (
    <View style={styles.settingGroup}>
      <Text style={styles.settingTitle}>{title}</Text>
      <View style={styles.settingRail}>
        {outlined && <View pointerEvents="none" style={styles.settingOutline} />}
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
