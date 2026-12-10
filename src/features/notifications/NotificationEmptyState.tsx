import { Text, View } from 'react-native';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createNotificationStyles } from './styles';

export function NotificationEmptyState({
  action,
  secondaryAction,
  text,
  title
}: {
  action?: { label: string; run: () => void };
  secondaryAction?: { label: string; run: () => void };
  text?: string;
  title: string;
}) {
  const { styles } = useReaderThemeStyles(createNotificationStyles);
  return (
    <View style={styles.centeredState}>
      <Text style={styles.stateTitle} accessibilityRole="header">
        {title}
      </Text>
      {text ? <Text style={styles.stateText}>{text}</Text> : null}
      {action || secondaryAction ? (
        <View style={styles.stateActions}>
          {action ? <AppButton label={action.label} onPress={action.run} /> : null}
          {secondaryAction ? (
            <AppButton variant="ghost" label={secondaryAction.label} onPress={secondaryAction.run} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
