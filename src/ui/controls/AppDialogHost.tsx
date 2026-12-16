import { useLayoutEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { attachDialogHost, type DialogButton, type DialogRequest } from './appDialog';
import { AppButton } from './ButtonControls';
import { createDialogStyles } from './styles';

export function AppDialogHost() {
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  useLayoutEffect(() => attachDialogHost(setDialog), []);
  return dialog ? <AppDialogView dialog={dialog} /> : null;
}

function buttonOrder(button: DialogButton) {
  return button.style === 'cancel' ? 2 : button.style === 'destructive' ? 1 : 0;
}

function buttonVariant(button: DialogButton, index: number, buttons: DialogButton[]) {
  if (button.style === 'destructive') return 'danger';
  if (button.style === 'cancel') return buttons.length > 2 ? 'ghost' : 'default';
  return index === (buttons.length > 2 ? 0 : buttons.length - 1) ? 'solid' : 'primary';
}

function AppDialogView({ dialog }: { dialog: DialogRequest }) {
  const { styles } = useReaderThemeStyles(createDialogStyles);
  const { title, message, buttons, dismiss, press } = dialog;
  const stacked = buttons.length > 2;
  const actions = stacked ? [...buttons].sort((a, b) => buttonOrder(a) - buttonOrder(b)) : buttons;
  return (
    <Modal transparent statusBarTranslucent navigationBarTranslucent visible onRequestClose={dismiss}>
      <SafeAreaView style={styles.layer} onTouchStart={recordUserInteraction}>
        <Pressable testID="app-dialog-backdrop" accessible={false} style={styles.backdrop} onPress={dismiss} />
        <View testID="app-dialog" style={styles.card} accessibilityViewIsModal>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
            <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={styles.title}>
              {title}
            </Text>
            {message ? <Text style={styles.message}>{message}</Text> : null}
            <View style={stacked ? styles.stack : styles.row}>
              {actions.map((button, index) => (
                <AppButton
                  key={`${index}:${button.text}`}
                  label={button.text}
                  size="lg"
                  style={stacked ? styles.action : styles.rowAction}
                  variant={buttonVariant(button, index, actions)}
                  onPress={() => press(button)}
                />
              ))}
            </View>
          </ScrollView>
        </View>
      </SafeAreaView>
    </Modal>
  );
}
