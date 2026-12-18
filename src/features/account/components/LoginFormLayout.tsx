import type { CustomLoginNotice } from '@/domain/session/customLoginMachine';
import type { AuthNotice } from '@/domain/session/siteSessionPrompts';
import type { ComponentProps, ReactNode } from 'react';
import { Keyboard, Text, TextInput, useWindowDimensions, View, type TextInputProps } from 'react-native';
import { ArrowLeft, X, type LucideIcon } from 'lucide-react-native';
import { IconButton } from '@/ui/controls/ButtonControls';
import { PillRail } from '@/ui/controls/SelectionControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { loginFormInsets, createLoginFormLayoutStyles } from '../loginStyles';

export { loginFormInsets };

export function dismissAnd(action: () => void) {
  return () => {
    Keyboard.dismiss();
    action();
  };
}

export function toAuthNotice(notice: CustomLoginNotice): AuthNotice {
  if (notice.tone === 'error') {
    return { kind: 'login-expired', tone: 'danger', message: notice.message };
  }
  if (notice.tone === 'warning') {
    return { kind: 'verification-required', tone: 'warning', message: notice.message };
  }
  return { kind: 'anonymous', tone: 'neutral', message: notice.message };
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
  const { styles } = useReaderThemeStyles(createLoginFormLayoutStyles);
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
  const { styles } = useReaderThemeStyles(createLoginFormLayoutStyles);
  return <View style={styles.fields}>{children}</View>;
}

export function LoginVerificationOptions(props: Omit<ComponentProps<typeof PillRail>, 'variant' | 'layout'>) {
  const { width, fontScale } = useWindowDimensions();
  const { settings } = useReaderThemeStyles(createLoginFormLayoutStyles);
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
  const { styles, theme } = useReaderThemeStyles(createLoginFormLayoutStyles);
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
          cursorColor={theme.accent}
          underlineColorAndroid="transparent"
          {...props}
          style={styles.input}
        />
      </View>
      {accessory ? <View style={styles.fieldAccessory}>{accessory}</View> : null}
    </View>
  );
}
