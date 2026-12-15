import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  NOTIFICATION_STORAGE_KEY,
  normalizeNotificationState,
  type NotificationState
} from '@/platform/notifications/notificationStore';

export async function saveNotificationState(state: NotificationState): Promise<NotificationState> {
  const normalized = normalizeNotificationState(state);
  await AsyncStorage.setItem(NOTIFICATION_STORAGE_KEY, JSON.stringify(normalized));
  return normalized;
}
