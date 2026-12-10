import type { CustomLoginNotice } from '@/domain/session/customLoginMachine';
import type { AuthNotice } from '@/domain/session/siteSessionPrompts';
import type { ComponentProps, ReactNode } from 'react';
import { StyleSheet, Text, TextInput, useWindowDimensions, View, type TextInputProps } from 'react-native';
import { ArrowLeft, X, type LucideIcon } from 'lucide-react-native';
import { IconButton } from '@/ui/controls/ButtonControls';
import { PillRail } from '@/ui/controls/SelectionControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createUiFontSizer,
  fontFamilyValue,
  readerRadii,
  textSizeStyle,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';

export function toAuthNotice(notice: CustomLoginNotice): AuthNotice {
  if (notice.tone === 'error') {
    return { kind: 'login-expired', tone: 'danger', message: notice.message };
  }
  if (notice.tone === 'warning') {
    return { kind: 'verification-required', tone: 'warning', message: notice.message };
  }
  return { kind: 'anonymous', tone: 'neutral', message: notice.message };
}

export const loginFormInsets = { maxWidth: 480, horizontal: 20 };

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  const size = createUiFontSizer(settings);
  return StyleSheet.create({
    header: {
      alignSelf: 'center',
      width: '100%',
      maxWidth: loginFormInsets.maxWidth,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingLeft: loginFormInsets.horizontal,
      paddingRight: 10,
      paddingTop: 12,
      paddingBottom: 18
    },
    compactHeader: { paddingTop: 4, paddingBottom: 6 },
    headerWithBack: { paddingLeft: 8, gap: 2 },
    titleBlock: { flex: 1, minWidth: 0, gap: 4 },
    title: { color: theme.ink, fontFamily, ...textSizeStyle(size(28), size(34)), fontWeight: '700' },
    compactTitle: { ...textSizeStyle(size(17), size(23)), fontWeight: '600' },
    subtitle: { color: theme.muted, fontFamily, ...textSizeStyle(size(13), size(18)) },
    fields: {
      borderColor: theme.line,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: readerRadii.surface,
      paddingHorizontal: 14
    },
    field: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    separatedField: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line },
    fieldContent: { flex: 1, minWidth: 0, paddingTop: 10 },
    fieldCaption: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    fieldLabel: {
      flexShrink: 1,
      color: theme.muted,
      fontFamily,
      ...textSizeStyle(size(13), size(18)),
      fontWeight: '500'
    },
    input: {
      minHeight: 48,
      paddingHorizontal: 0,
      paddingVertical: 8,
      color: theme.ink,
      fontFamily,
      ...textSizeStyle(size(16), size(22))
    },
    fieldAccessory: { alignSelf: 'flex-end', marginRight: -8 }
  });
}

export function LoginFormHeader({
  title,
  subtitle,
  compact,
  onBack,
  onClose
}: {
  title: string;
  subtitle?: string;
  compact?: boolean;
  onBack?: () => void;
  onClose: () => void;
}) {
  const { styles } = useReaderThemeStyles(createStyles);
  return (
    <View
      style={[styles.header, compact && styles.compactHeader, onBack && styles.headerWithBack]}
      testID="unified-login-header"
    >
      {onBack ? (
        <IconButton testID="unified-login-back" icon={ArrowLeft} iconOnly label="返回" onPress={onBack} />
      ) : null}
      <View style={styles.titleBlock}>
        <Text accessibilityRole="header" style={[styles.title, compact && styles.compactTitle]}>
          {title}
        </Text>
        {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
      </View>
      <IconButton testID="unified-login-close" icon={X} iconOnly label="关闭" onPress={onClose} />
    </View>
  );
}

export function LoginFields({ children }: { children: ReactNode }) {
  const { styles } = useReaderThemeStyles(createStyles);
  return <View style={styles.fields}>{children}</View>;
}

export function LoginVerificationOptions(props: Omit<ComponentProps<typeof PillRail>, 'variant' | 'layout'>) {
  const { width, fontScale } = useWindowDimensions();
  const { settings } = useReaderThemeStyles(createStyles);
  const widthPerOption =
    (Math.min(width, loginFormInsets.maxWidth) - 2 * loginFormInsets.horizontal) / props.items.length;
  const stack = widthPerOption < 110 * settings.uiFontScale * fontScale;
  return <PillRail {...props} variant="segments" layout={stack ? 'stack' : 'wrap'} />;
}

export function LoginField({
  label,
  icon: Icon,
  separated,
  accessory,
  ...props
}: Omit<TextInputProps, 'style'> & { label: string; icon: LucideIcon; separated?: boolean; accessory?: ReactNode }) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  return (
    <View style={[styles.field, separated && styles.separatedField]}>
      <View style={styles.fieldContent}>
        <View style={styles.fieldCaption}>
          <Icon size={15} color={theme.muted} strokeWidth={1.8} accessible={false} />
          <Text accessible={false} style={styles.fieldLabel}>
            {label}
          </Text>
        </View>
        <TextInput
          accessibilityLabel={label}
          placeholderTextColor={theme.muted}
          cursorColor={theme.dark ? theme.primary : theme.primaryStrong}
          underlineColorAndroid="transparent"
          {...props}
          style={styles.input}
        />
      </View>
      {accessory ? <View style={styles.fieldAccessory}>{accessory}</View> : null}
    </View>
  );
}
