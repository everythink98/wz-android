import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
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
