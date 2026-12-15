import type { ComponentProps } from 'react';
import {
  Switch,
  TextInput as NativeTextInput,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle
} from 'react-native';
import { TextInput } from 'react-native-paper';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createInputControlsStyles } from './styles';

export function AppTextInput({
  style,
  inputStyle,
  variant = 'outlined',
  disabled,
  editable,
  theme: inputTheme,
  render: renderInput = (nativeProps) => <NativeTextInput {...nativeProps} />,
  ...props
}: Omit<ComponentProps<typeof TextInput>, 'style'> & {
  style?: StyleProp<ViewStyle>;
  inputStyle?: StyleProp<TextStyle>;
}) {
  const { styles, theme } = useReaderThemeStyles(createInputControlsStyles);
  return (
    <View style={[styles.container, style]}>
      <TextInput
        {...props}
        variant={variant}
        label={props.label ?? props.accessibilityLabel}
        disabled={disabled || editable === false}
        editable={editable}
        theme={{ ...inputTheme, colors: { ...inputTheme?.colors, background: theme.surface } }}
        placeholderTextColor={theme.muted}
        style={[styles.field, styles.label, inputStyle]}
        render={(nativeProps) =>
          renderInput({
            ...nativeProps,
            style: [nativeProps.style, styles.field, inputStyle],
            'aria-label': props['aria-label'] ?? props.accessibilityLabel ?? nativeProps['aria-label'],
            accessibilityHint: props.accessibilityHint ?? nativeProps.accessibilityHint
          })
        }
      />
    </View>
  );
}

export function AppSwitch({
  onValueChange,
  disabled,
  ...props
}: Omit<ComponentProps<typeof Switch>, 'trackColor' | 'thumbColor'>) {
  const { theme } = useReaderThemeStyles(createInputControlsStyles);
  return (
    <Switch
      {...props}
      disabled={disabled}
      onValueChange={onValueChange}
      trackColor={{ false: theme.lineStrong, true: theme.primary }}
      thumbColor={theme.dark ? theme.ink : theme.surface}
    />
  );
}
