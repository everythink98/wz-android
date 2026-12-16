import type { LucideIcon } from 'lucide-react-native';
import { Keyboard, Text, View } from 'react-native';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createPersonalStyles } from './personalStyles';

export function StoreEmpty({
  icon: Icon,
  text,
  action
}: {
  icon: LucideIcon;
  text: string;
  action?: { label: string; onPress: () => void };
}) {
  const { styles, theme } = useReaderThemeStyles(createPersonalStyles);
  return (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Icon size={26} strokeWidth={1.6} color={theme.accent} accessible={false} />
      </View>
      <Text style={styles.emptyLabel}>{text}</Text>
      {action ? (
        <AppButton
          label={action.label}
          style={styles.action}
          variant="primary"
          onPress={() => {
            Keyboard.dismiss();
            action.onPress();
          }}
        />
      ) : null}
    </View>
  );
}
