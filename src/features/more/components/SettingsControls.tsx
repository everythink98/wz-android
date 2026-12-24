import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { ChevronRight, type LucideIcon } from 'lucide-react-native';
import { ActivityIndicator } from 'react-native-paper';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { DisclosureChevron } from '@/ui/controls/ExpandableControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createSettingsStyles } from '../settingsStyles';

type ActionProps = {
  accessibilityHint?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  label: string;
  testID?: string;
  onPress: () => void;
};

export function SiteSettingRow({
  accessibilityHint,
  accessibilityLabel,
  children,
  description,
  disabled = false,
  expanded,
  icon: Icon,
  label,
  testID,
  value,
  onPress
}: ActionProps & {
  children?: ReactNode;
  description?: string;
  expanded?: boolean;
  icon?: LucideIcon;
  value?: string;
}) {
  const { styles, theme } = useReaderThemeStyles(createSettingsStyles);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled, expanded }}
      disabled={disabled}
      style={({ pressed }) => [styles.row, pressed && styles.pressed, disabled && styles.disabled]}
      onPress={() => {
        recordUserInteraction();
        onPress();
      }}
    >
      <View style={styles.rowLine}>
        {Icon ? (
          <Icon size={20} strokeWidth={1.8} color={expanded ? styles.accent.color : theme.muted} accessible={false} />
        ) : null}
        <Text style={[styles.title, styles.grow, expanded && styles.accent]}>{label}</Text>
        {children ?? (
          <View style={styles.trailing}>
            {value ? <Text style={[styles.value, expanded === undefined && styles.actionValue]}>{value}</Text> : null}
            {expanded === undefined ? (
              <ChevronRight size={18} strokeWidth={1.8} color={theme.muted} accessible={false} />
            ) : (
              <DisclosureChevron expanded={expanded} color={expanded ? styles.accent.color : theme.muted} size={18} />
            )}
          </View>
        )}
      </View>
      {description ? <Text style={styles.description}>{description}</Text> : null}
    </Pressable>
  );
}

export function SettingsAction({
  accessibilityLabel,
  disabled = false,
  grow = false,
  icon: Icon,
  label,
  loading = false,
  tone = 'secondary',
  onPress,
  ...props
}: ActionProps & {
  grow?: boolean;
  icon?: LucideIcon;
  loading?: boolean;
  tone?: 'primary' | 'secondary' | 'danger' | 'confirm';
}) {
  const { styles, theme } = useReaderThemeStyles(createSettingsStyles);
  const inactive = disabled && !loading;
  const color = inactive
    ? theme.muted
    : tone === 'confirm'
      ? theme.onPrimary
      : tone === 'danger'
        ? theme.danger
        : tone === 'primary'
          ? styles.accent.color
          : theme.ink;
  return (
    <Pressable
      {...props}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: disabled || loading, busy: loading }}
      disabled={disabled || loading}
      style={[styles.action, grow && styles.grow]}
      onPress={() => {
        recordUserInteraction();
        onPress();
      }}
    >
      {({ pressed }) => (
        <View
          style={[
            styles.face,
            grow && styles.fluidFace,
            !inactive && styles[tone],
            pressed && !loading && styles.pressed,
            inactive && styles.disabled
          ]}
        >
          {loading ? (
            <ActivityIndicator accessible={false} size={16} color={color} />
          ) : Icon ? (
            <Icon size={16} strokeWidth={1.8} color={color} accessible={false} />
          ) : null}
          <Text style={[styles.actionLabel, { color }]}>{label}</Text>
        </View>
      )}
    </Pressable>
  );
}

export function SettingsDisclosure({
  label,
  accessibilityHint,
  expanded,
  icon: Icon,
  onPress
}: Pick<ActionProps, 'label' | 'accessibilityHint' | 'onPress'> & { expanded: boolean; icon: LucideIcon }) {
  const { styles, theme } = useReaderThemeStyles(createSettingsStyles);
  const color = expanded ? styles.accent.color : theme.muted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ expanded }}
      style={[styles.action, styles.grow]}
      onPress={onPress}
    >
      {({ pressed }) => (
        <View style={[styles.disclosure, (expanded || pressed) && styles.primary]}>
          {Icon ? <Icon size={16} color={color} strokeWidth={1.8} accessible={false} /> : null}
          <Text style={[styles.actionLabel, { color }]}>{label}</Text>
          <DisclosureChevron expanded={expanded} color={color} size={16} />
        </View>
      )}
    </Pressable>
  );
}

export function SettingsFormActions({
  busy,
  busyLabel = '保存中',
  confirmLabel,
  disabled,
  leading,
  onCancel,
  onConfirm,
  onDelete
}: {
  busy: boolean;
  busyLabel?: string;
  confirmLabel: string;
  disabled?: boolean;
  leading?: ReactNode;
  onCancel: () => void;
  onConfirm: () => void;
  onDelete?: () => void;
}) {
  const { styles } = useReaderThemeStyles(createSettingsStyles);
  return (
    <View style={[styles.actions, styles.formActions]}>
      {leading}
      {onDelete ? <SettingsAction label="删除" tone="danger" disabled={busy} onPress={onDelete} /> : null}
      {!leading && <View style={styles.grow} />}
      <SettingsAction grow={!!leading} label="取消" disabled={busy} onPress={onCancel} />
      <SettingsAction
        grow={!!leading}
        label={busy ? busyLabel : confirmLabel}
        tone="confirm"
        loading={busy}
        disabled={disabled}
        onPress={onConfirm}
      />
    </View>
  );
}
