import { fillSpace } from '@/ui/theme/layout';
import { useAndroidModalKeyboard } from './useAndroidModalKeyboard';
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { useContext, useLayoutEffect, type ReactNode, type RefObject } from 'react';
import { Modal, Platform, Pressable, Text, View } from 'react-native';
import { X } from 'lucide-react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { IconButton } from './ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { NavigationGlass } from '@/ui/navigation/NavigationGlass';
import {
  ComposerKeyboardHost,
  type ComposerKeyboardHostHandle,
  type ComposerImeInsetsEvent
} from '@/ui/composer/ComposerKeyboardHost';
import Animated, { useAnimatedStyle, useEvent, useSharedValue } from 'react-native-reanimated';
import { createModalSheetFrameStyles } from './styles';

export function ModalSheetHeader({
  title,
  subtitle,
  closeLabel,
  closeDisabled = false,
  onClose
}: {
  title: string;
  subtitle?: string;
  closeLabel: string;
  closeDisabled?: boolean;
  onClose: () => void;
}) {
  const { styles } = useReaderThemeStyles(createModalSheetFrameStyles);
  return (
    <View testID="modal-sheet-header" style={styles.header}>
      <View style={styles.headerCopy}>
        <Text accessibilityRole="header" style={styles.title}>
          {title}
        </Text>
        {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
      </View>
      <IconButton icon={X} iconOnly label={closeLabel} disabled={closeDisabled} onPress={onClose} />
    </View>
  );
}

export function ModalSheetFrame({
  backdropLabel,
  bottomInset = 0,
  children,
  keyboardAvoiding = true,
  keyboardAvoidingEnabled = true,
  keyboardHostRef,
  useAvailableHeight = false,
  visible,
  onRequestClose
}: {
  backdropLabel: string;
  bottomInset?: number;
  children: ReactNode;
  keyboardAvoiding?: boolean;
  keyboardAvoidingEnabled?: boolean;
  keyboardHostRef?: RefObject<ComposerKeyboardHostHandle | null>;
  useAvailableHeight?: boolean;
  visible: boolean;
  onRequestClose: () => void;
}) {
  const { styles } = useReaderThemeStyles(createModalSheetFrameStyles);
  const safeAreaInsets = useContext(SafeAreaInsetsContext);
  const localImeInsets = Platform.OS === 'android' && Number(Platform.Version) >= 30 && !!keyboardHostRef;
  const trackImeInsets = localImeInsets && keyboardAvoiding && keyboardAvoidingEnabled && visible;
  const imeBottom = useSharedValue(0);
  useLayoutEffect(() => {
    if (!trackImeInsets) imeBottom.value = 0;
  }, [imeBottom, trackImeInsets]);
  const onImeInsets = useEvent<ComposerImeInsetsEvent>(
    (event) => {
      'worklet';
      imeBottom.set(event.bottom);
    },
    ['onImeInsets']
  );
  const imeStyle = useAnimatedStyle(() => ({ paddingBottom: trackImeInsets ? imeBottom.value : 0 }));
  const keyboard = useAndroidModalKeyboard(visible && keyboardAvoiding && !localImeInsets);
  const sheet = (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={backdropLabel}
        style={styles.backdrop}
        onPress={onRequestClose}
      />
      <View
        testID="modal-sheet"
        style={[
          styles.sheet,
          useAvailableHeight && { maxHeight: '100%', marginTop: safeAreaInsets?.top ?? 0, flexShrink: 1 },
          { paddingBottom: Math.max(18, safeAreaInsets?.bottom ?? 0) },
          bottomInset ? { marginBottom: bottomInset, flexShrink: 1 } : null
        ]}
      >
        <NavigationGlass variant="surface" />
        <View style={styles.handle} />
        {children}
      </View>
    </>
  );

  const content = localImeInsets ? (
    <Animated.View
      onTouchStart={recordUserInteraction}
      onTouchMove={recordUserInteraction}
      style={[styles.root, imeStyle]}
    >
      {sheet}
    </Animated.View>
  ) : (
    <View
      onLayout={keyboard.onLayout}
      style={[styles.root, { paddingBottom: keyboardAvoidingEnabled ? keyboard.paddingBottom : 0 }]}
      onTouchStart={recordUserInteraction}
      onTouchMove={recordUserInteraction}
    >
      {sheet}
    </View>
  );
  return (
    <Modal transparent visible={visible} animationType="fade" onRequestClose={onRequestClose}>
      {keyboardHostRef ? (
        <ComposerKeyboardHost
          ref={keyboardHostRef}
          enabled={visible}
          trackImeInsets={trackImeInsets}
          onImeInsets={trackImeInsets ? onImeInsets : undefined}
          testID="composer-modal-keyboard-host"
          style={fillSpace}
        >
          {content}
        </ComposerKeyboardHost>
      ) : (
        content
      )}
    </Modal>
  );
}
