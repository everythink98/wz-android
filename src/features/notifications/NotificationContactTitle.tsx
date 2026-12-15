import { ChevronRight } from 'lucide-react-native';
import { Pressable, Text } from 'react-native';
import type { UserReference } from '@/domain/forum/models';
import { Avatar } from '@/ui/avatar/Avatar';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createNotificationContactTitleStyles } from './styles';

export function NotificationContactTitle({ user, onPress }: { user: UserReference; onPress: () => void }) {
  const { styles, theme } = useReaderThemeStyles(createNotificationContactTitleStyles);
  return (
    <Pressable
      style={styles.title}
      accessibilityRole="button"
      accessibilityLabel={`查看 ${user.displayName} 的主页`}
      onPress={onPress}
    >
      <Avatar small contentSource={user.source} name={user.displayName} uri={user.avatar} />
      <Text style={styles.name} numberOfLines={1}>
        {user.displayName}
      </Text>
      <ChevronRight size={15} color={theme.muted} accessibilityElementsHidden importantForAccessibility="no" />
    </Pressable>
  );
}
