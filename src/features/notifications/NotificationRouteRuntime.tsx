import type { QueryClient } from '@tanstack/react-query';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { ReadGateway } from '@/sources/readGateway';
import type { NotificationsRuntimeValue } from './useNotificationsRuntime';

export type NotificationRouteRuntimeValue = NotificationsRuntimeValue & {
  composer: {
    ensureNodeImageApiKey: () => Promise<string | null>;
    ensureWritableSession: (source: NotificationSource) => Promise<WritableSessionTicket>;
    getDiscourseEmojiUrls: ReadGateway['getEmojiUrls'];
    isWritableSessionTicketCurrent: (ticket: WritableSessionTicket) => boolean;
  };
  contentWidth: number;
  notify: (message: string) => void;
  reconcileAccountStatus: (source: NotificationSource) => Promise<AccountReconcileResult>;
  openAccountSurface: (
    source: NotificationSource,
    message: string,
    request?: LinuxDoVerificationRequest
  ) => Promise<void>;
};

export const { Provider: NotificationRouteRuntimeProvider, useRuntime: useNotificationRouteRuntime } =
  createRouteRuntime<NotificationRouteRuntimeValue>('NotificationRouteRuntimeProvider');

export function refreshAfterNotificationWrite(
  client: QueryClient,
  refreshSnapshots: NotificationsRuntimeValue['refreshSnapshots'],
  target: Parameters<typeof forumQueryKeys.notificationSnapshot>[0],
  detailKey?: ReturnType<typeof forumQueryKeys.notificationDetail>
) {
  return Promise.allSettled([
    ...(detailKey ? [client.invalidateQueries({ queryKey: detailKey })] : []),
    client.invalidateQueries({ queryKey: [...forumQueryKeys.notifications(target.source), 'list'] }),
    client.invalidateQueries({ queryKey: [...forumQueryKeys.notifications('all'), 'list'] }),
    refreshSnapshots(target)
  ]);
}
