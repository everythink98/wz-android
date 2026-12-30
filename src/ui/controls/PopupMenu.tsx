import { recordUserInteraction } from '@/platform/activity/userPresence';
import { useContext, useState, type ReactNode } from 'react';
import {
  Dimensions,
  Modal,
  Pressable,
  ScrollView,
  Text,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle
} from 'react-native';
import { SafeAreaInsetsContext, type EdgeInsets } from 'react-native-safe-area-context';
import type { LucideIcon } from 'lucide-react-native';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { NavigationGlass } from '@/ui/navigation/NavigationGlass';
import { TOUCH_HIT_SLOP } from './touchTarget';
import { createPopupMenuStyles } from './styles';

export type MenuAnchor = { x: number; y: number; width: number; height: number };

export function menuPlacement(
  anchor: MenuAnchor,
  insets: EdgeInsets,
  maxWidth: number,
  maxHeight: number,
  gap: number
): ViewStyle {
  const viewport = Dimensions.get('window');
  const margin = 8;
  const start = insets.left + margin;
  const end = viewport.width - insets.right - margin;
  const width = Math.min(maxWidth, end - start);
  const above = anchor.y - gap - insets.top - margin;
  const below = viewport.height - insets.bottom - margin - anchor.y - anchor.height - gap;
  const opensAbove = below < maxHeight && above > below;
  return {
    position: 'absolute',
    left: Math.max(start, Math.min(anchor.x + anchor.width, end) - width),
    width,
    maxHeight: Math.min(maxHeight, opensAbove ? above : below),
    ...(opensAbove ? { bottom: viewport.height - anchor.y + gap } : { top: anchor.y + anchor.height + gap })
  };
}

export function PopupMenu({
  accessibilityLabel,
  children,
  placementStyle,
  scrollable = false,
  testID,
  visible,
  onLayerLayout,
  onRequestClose
}: {
  accessibilityLabel: string;
  children: ReactNode;
  placementStyle: StyleProp<ViewStyle>;
  scrollable?: boolean;
  testID?: string;
  visible: boolean;
  onLayerLayout?: (event: LayoutChangeEvent) => void;
  onRequestClose: () => void;
}) {
  const { styles } = useReaderThemeStyles(createPopupMenuStyles);
  const { height } = useWindowDimensions();
  const insets = useContext(SafeAreaInsetsContext);
  const [layerHeight, setLayerHeight] = useState<number>();
  const placement = StyleSheet.flatten(placementStyle);
  const top = typeof placement?.top === 'number' ? placement.top : (insets?.top ?? 0);
  const bottom = typeof placement?.bottom === 'number' ? placement.bottom : (insets?.bottom ?? 0);
  const available = Math.max(0, (layerHeight ?? height) - top - bottom);
  const maxHeight = Math.min(available, typeof placement?.maxHeight === 'number' ? placement.maxHeight : available);
  return (
    <Modal
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      visible={visible}
      animationType="fade"
      onRequestClose={onRequestClose}
    >
      <View
        style={styles.layer}
        onLayout={(event) => {
          if (scrollable) setLayerHeight(event.nativeEvent.layout.height);
          onLayerLayout?.(event);
        }}
        onTouchStart={recordUserInteraction}
        onTouchMove={recordUserInteraction}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          style={styles.dismiss}
          onPress={onRequestClose}
        />
        <View testID={testID} style={[styles.menu, placementStyle, scrollable && { maxHeight }]}>
          <NavigationGlass variant="surface" />
          {scrollable ? (
            <ScrollView testID={testID && `${testID}-scroll`} keyboardShouldPersistTaps="handled">
              {children}
            </ScrollView>
          ) : (
            children
          )}
        </View>
      </View>
    </Modal>
  );
}

export function PopupMenuItem({
  compact = false,
  disabled = false,
  icon,
  label,
  last = false,
  selected = false,
  onPress
}: {
  compact?: boolean;
  disabled?: boolean;
  icon?: LucideIcon;
  label: string;
  last?: boolean;
  selected?: boolean;
  onPress: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createPopupMenuStyles);
  const Icon = icon;
  return (
    <Pressable
      hitSlop={TOUCH_HIT_SLOP}
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      disabled={disabled}
      accessibilityState={{ disabled: disabled || undefined, selected: selected || undefined }}
      style={[
        styles.item,
        compact && styles.itemCompact,
        selected && styles.itemSelected,
        last && styles.itemLast,
        disabled && styles.itemDisabled
      ]}
      onPress={onPress}
    >
      {Icon ? (
        <Icon size={17} color={selected ? theme.primary : theme.ink} strokeWidth={1.8} accessible={false} />
      ) : null}
      <Text style={[styles.text, compact && styles.textCompact, selected && styles.textSelected]}>{label}</Text>
    </Pressable>
  );
}
