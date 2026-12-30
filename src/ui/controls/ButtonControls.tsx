import { invisible } from '@/ui/theme/layout';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import type { ReactNode } from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { BusyIndicator } from './BusyIndicator';
import { IconButton as PaperIconButton, TouchableRipple } from 'react-native-paper';
import type { LucideIcon } from 'lucide-react-native';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { COMPACT_BUTTON_HIT_SLOP, TOUCH_HIT_SLOP } from './touchTarget';
import { createButtonControlsStyles } from './styles';

export function FloatingIconButton({
  backdrop,
  disabled = false,
  icon: Icon,
  label,
  onPress
}: {
  backdrop?: ReactNode;
  disabled?: boolean;
  icon: LucideIcon;
  label: string;
  onPress: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createButtonControlsStyles);
  const color = backdrop ? theme.accent : theme.onPrimary;
  const button = (
    <PaperIconButton
      collapsableChildren={false}
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      icon={({ size, color }) => <Icon size={size} color={color} strokeWidth={1.8} accessible={false} />}
      iconColor={color}
      size={22}
      style={[styles.floating, backdrop ? styles.transparent : undefined]}
      onPress={() => {
        recordUserInteraction();
        onPress();
      }}
    />
  );
  return backdrop ? (
    <View style={styles.floatingBackdrop}>
      {backdrop}
      {button}
    </View>
  ) : (
    button
  );
}

export function IconButton({
  active = false,
  activeColor,
  disabled = false,
  ghost = false,
  iconOnly = false,
  icon: Icon,
  iconSize,
  label,
  loading = false,
  testID,
  onPress
}: {
  active?: boolean;
  activeColor?: string;
  disabled?: boolean;
  ghost?: boolean;
  iconOnly?: boolean;
  icon: LucideIcon;
  iconSize?: number;
  label: string;
  loading?: boolean;
  testID?: string;
  onPress: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createButtonControlsStyles);
  const color = active ? activeColor || theme.accent : theme.ink;
  const size = iconSize ?? (iconOnly ? 20 : 18);
  const press = () => {
    recordUserInteraction();
    onPress();
  };
  const state = { disabled: disabled || loading, selected: active, busy: loading };
  const icon = () => (
    <Icon size={size} color={color} fill={active ? color : 'none'} strokeWidth={1.8} accessible={false} />
  );
  if (iconOnly)
    return (
      <PaperIconButton
        testID={testID}
        collapsableChildren={false}
        accessibilityLabel={label}
        accessibilityState={state}
        disabled={state.disabled}
        loading={loading}
        icon={icon}
        iconColor={color}
        size={size}
        style={[styles.iconOnly, disabled && styles.disabled]}
        onPress={press}
      />
    );
  return (
    <TextButton
      testID={testID}
      label={label}
      icon={Icon}
      iconSize={size}
      activeColor={activeColor}
      selected={active}
      disabled={disabled}
      loading={loading}
      variant={ghost ? 'ghost' : 'default'}
      onPress={onPress}
    />
  );
}

type AppButtonProps = {
  accessibilityHint?: string;
  accessibilityLabel?: string;
  backdrop?: ReactNode;
  compact?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  icon?: LucideIcon;
  label: string;
  loading?: boolean;
  minWidth?: number;
  selected?: boolean;
  size?: 'md' | 'lg';
  style?: StyleProp<ViewStyle>;
  testID?: string;
  tiny?: boolean;
  trailingIcon?: boolean;
  variant?: 'default' | 'danger' | 'ghost' | 'primary' | 'solid';
  onPress: () => void;
};

export const AppButton: (props: AppButtonProps) => ReturnType<typeof TextButton> = TextButton;

function TextButton({
  accessibilityHint,
  accessibilityLabel,
  activeColor,
  backdrop,
  compact = false,
  disabled = false,
  expanded,
  icon: Icon,
  iconSize,
  label,
  loading,
  minWidth,
  selected,
  size = 'md',
  style,
  testID,
  tiny = false,
  trailingIcon = false,
  variant = 'default',
  onPress
}: AppButtonProps & { activeColor?: string; iconSize?: number }) {
  const { styles, theme } = useReaderThemeStyles(createButtonControlsStyles);
  const busy = loading === true;
  const isDisabled = disabled || busy;
  const mutedDisabled = disabled && !busy;
  const color =
    mutedDisabled || (tiny && variant === 'default' && !selected)
      ? theme.muted
      : variant === 'solid'
        ? theme.onPrimary
        : variant === 'danger'
          ? theme.danger
          : variant === 'primary' || selected
            ? theme.accent
            : theme.ink;
  const glyphSize = iconSize ?? (compact || tiny ? 14 : size === 'lg' ? 17 : 15);
  const glyphColor = selected && activeColor && !mutedDisabled ? activeColor : color;
  const button = (
    <TouchableRipple
      testID={testID}
      collapsableChildren={false}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: isDisabled, busy, selected, expanded }}
      disabled={isDisabled}
      hitSlop={compact || tiny ? COMPACT_BUTTON_HIT_SLOP : TOUCH_HIT_SLOP}
      style={[
        styles.button,
        minWidth !== undefined ? { minWidth } : undefined,
        tiny && styles.tiny,
        variant === 'primary' && styles.primary,
        variant === 'solid' && styles.solid,
        variant === 'danger' && styles.danger,
        variant === 'ghost' && styles.ghost,
        selected && styles.active,
        mutedDisabled &&
          (variant === 'solid' || variant === 'primary' || variant === 'danger') &&
          styles.disabledNeutral,
        backdrop ? styles.transparent : undefined,
        style
      ]}
      onPress={() => {
        recordUserInteraction();
        onPress();
      }}
    >
      <View
        style={[
          styles.content,
          size === 'lg' && styles.largeContent,
          (compact || tiny) && styles.compactContent,
          trailingIcon && styles.trailingIconContent
        ]}
      >
        {Icon ? (
          <View style={[styles.iconSlot, { width: glyphSize, height: glyphSize }]}>
            {busy ? (
              <BusyIndicator accessible={false} size={glyphSize} color={color} />
            ) : (
              <Icon
                size={glyphSize}
                color={glyphColor}
                fill={selected ? glyphColor : 'none'}
                strokeWidth={1.8}
                accessible={false}
              />
            )}
          </View>
        ) : null}
        <Text
          style={[
            styles.text,
            busy && !Icon && invisible,
            (variant === 'solid' || variant === 'primary') && styles.textEmphasis,
            size === 'lg' && styles.textLarge,
            (compact || tiny) && styles.textCompact,
            { color }
          ]}
        >
          {label}
        </Text>
        {busy && !Icon ? (
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.iconSlot]}>
            <BusyIndicator accessible={false} size={glyphSize} color={color} />
          </View>
        ) : null}
      </View>
    </TouchableRipple>
  );
  return backdrop ? (
    <View>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.backdrop]}>
        {backdrop}
      </View>
      {button}
    </View>
  ) : (
    button
  );
}
