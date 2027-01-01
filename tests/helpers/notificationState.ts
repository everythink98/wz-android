import { decideChatDelivery, type ChatDeliveryScan } from '@/domain/notifications/chatDelivery';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  NOTIFICATION_STORAGE_KEY,
  normalizeNotificationState,
  loadNotificationState,
  advanceNotificationDelivery,
  recordNotificationDelivery,
  type NotificationState
} from '@/platform/notifications/notificationStore';

export async function saveNotificationState(state: NotificationState): Promise<NotificationState> {
  const normalized = normalizeNotificationState(state);
  await AsyncStorage.setItem(NOTIFICATION_STORAGE_KEY, JSON.stringify(normalized));
  return normalized;
}

type Commit = Parameters<typeof recordNotificationDelivery>;

export function planScan(
  previous: Parameters<typeof advanceNotificationDelivery>[0],
  identity: string,
  ids: string[],
  { chat }: { chat?: ChatDeliveryScan } = {}
) {
  const baseline = previous?.baselineReady && previous.identityKey === identity ? previous : undefined;
  return advanceNotificationDelivery(
    previous,
    identity,
    ids,
    chat && decideChatDelivery(baseline?.chat, chat, new Set(baseline?.deliveredIds))
  );
}

export async function recordScan(
  source: Commit[0],
  scope: Commit[1],
  ids: string[],
  { chat, ...fields }: Commit[3] & { chat?: ChatDeliveryScan },
  delivery?: Commit[4]
) {
  const state = await loadNotificationState();
  return recordNotificationDelivery(
    source,
    scope,
    planScan(state.sources[source], scope.identityKey, ids, { chat }),
    fields,
    delivery
  );
}
