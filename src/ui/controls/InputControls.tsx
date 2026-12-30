import { Search } from 'lucide-react-native';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { IconButton } from './ButtonControls';
import { useRef, useState, type RefObject, type ReactNode, type ComponentProps } from 'react';
import {
  StyleSheet,
  Switch,
  TextInput,
  View,
  useWindowDimensions,
  type TextInputInstance,
  type StyleProp,
  type TextStyle,
  type ViewStyle
} from 'react-native';
import Animated, { useAnimatedStyle, withTiming } from 'react-native-reanimated';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createInputControlsStyles } from './styles';

export function AppTextInput({
  style,
  inputStyle,
  label,
  editable = true,
  onFocus,
  onBlur,
  placeholder,
  error,
  ...props
}: Omit<ComponentProps<typeof TextInput>, 'style' | 'defaultValue'> & {
  label?: string;
  error?: boolean;
  style?: StyleProp<ViewStyle>;
  inputStyle?: StyleProp<TextStyle>;
}) {
  const { styles, theme } = useReaderThemeStyles(createInputControlsStyles);
  const { fontScale } = useWindowDimensions();
  const [focused, setFocused] = useState(false);
  const backgroundColor = StyleSheet.flatten(style)?.backgroundColor ?? styles.container.backgroundColor;
  const title = label ?? props.accessibilityLabel;
  const floating = focused || !!props.value;
  const accent = error ? theme.danger : focused ? theme.accent : undefined;
  const minHeight = Math.ceil(56 * fontScale);
  const paddingVertical = Math.ceil(8 * fontScale);
  // 标签槽与首行等高。围绕中心缩放后直接移到上边框，无需测量文字或跟踪多行高度。
  const labelMotion = useAnimatedStyle(() => ({
    transform: [
      { translateY: withTiming(floating ? -minHeight / 2 : 0, { duration: 150 }) },
      { scale: withTiming(floating ? 0.75 : 1, { duration: 150 }) }
    ]
  }));
  return (
    <View style={[styles.container, style]}>
      <View
        pointerEvents="none"
        style={[styles.outline, { borderWidth: focused ? 2 : 1, borderColor: accent ?? theme.lineStrong }]}
      />
      <TextInput
        {...props}
        editable={editable}
        accessibilityLabel={props.accessibilityLabel ?? title}
        accessibilityState={{ ...props.accessibilityState, disabled: !editable || props.accessibilityState?.disabled }}
        onFocus={(event) => {
          setFocused(true);
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          onBlur?.(event);
        }}
        placeholder={floating || !title ? placeholder : undefined}
        placeholderTextColor={theme.muted}
        selectionColor={theme.accent}
        style={[
          styles.field,
          { minHeight, paddingVertical },
          props.multiline && { paddingTop: Math.ceil(10 * fontScale), textAlignVertical: 'top' },
          inputStyle
        ]}
      />
      {title ? (
        <View pointerEvents="none" style={[styles.labelSlot, { height: minHeight }]}>
          <Animated.Text
            accessible={false}
            numberOfLines={1}
            style={[styles.label, { backgroundColor }, accent && { color: accent }, labelMotion]}
          >
            {title}
          </Animated.Text>
        </View>
      ) : null}
    </View>
  );
}

export function SearchField({
  inputRef,
  focusLabel,
  iconStyle,
  inputStyle,
  style,
  children,
  ...input
}: Omit<ComponentProps<typeof TextInput>, 'style' | 'ref' | 'children'> & {
  inputRef?: RefObject<TextInputInstance | null>;
  focusLabel: string;
  style: StyleProp<ViewStyle>;
  iconStyle?: StyleProp<ViewStyle>;
  inputStyle: StyleProp<TextStyle>;
  children: ReactNode;
}) {
  const local = useRef<TextInputInstance>(null);
  const field = inputRef ?? local;
  const { theme } = useReaderThemeStyles(createInputControlsStyles);
  return (
    <View style={style} testID={`${input.testID}-container`}>
      <View style={iconStyle}>
        <IconButton
          label={focusLabel}
          testID={`${input.testID}-icon`}
          icon={Search}
          iconSize={18}
          iconOnly
          ghost
          onPress={() => {
            recordUserInteraction();
            field.current?.focus();
          }}
        />
      </View>
      <TextInput
        ref={field}
        style={inputStyle}
        accessibilityRole="search"
        placeholderTextColor={theme.muted}
        selectionColor={theme.primarySoft}
        cursorColor={theme.primaryStrong}
        selectionHandleColor={theme.primaryStrong}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        onChange={recordUserInteraction}
        {...input}
      />
      {children}
    </View>
  );
}

export function AppSwitch(props: Omit<ComponentProps<typeof Switch>, 'trackColor' | 'thumbColor'>) {
  const { theme } = useReaderThemeStyles(createInputControlsStyles);
  return (
    <Switch
      {...props}
      trackColor={{ false: theme.lineStrong, true: theme.primary }}
      thumbColor={theme.dark ? theme.ink : theme.surface}
    />
  );
}
