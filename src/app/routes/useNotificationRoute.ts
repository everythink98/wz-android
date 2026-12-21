import { useMemo } from 'react';
import type { useReaderRuntime } from '../useReaderRuntime';
import type { AccountRuntime as Account } from '@/features/account/accountCapabilities';
import type { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import {
  notificationInboxServices,
  notificationSettingsServices,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { openNotificationsRoute } from '../appNavigation';

type NotificationInputs = {
  appActive: boolean;
  contentSources: Pick<
    ReturnType<typeof useReaderRuntime>['contentSources'],
    'hasCommittedSourceSettings' | 'visibleNotificationSources' | 'persistedNotificationAccess'
  >;
  read: Pick<
    Account['read'],
    | 'notificationFetcher'
    | 'notificationSessionMatches'
    | 'getLinuxDoUserAgent'
    | 'getNodeSeekUserAgent'
    | 'readGateway'
    | 'reconcileAccountStatus'
    | 'forumSessionEpochs'
    | 'accountSessionViewModels'
    | 'sessionsReady'
  >;
  write: Pick<
    Account['write'],
    | 'ensureNodeImageApiKey'
    | 'ensureWritableSession'
    | 'isWritableSessionTicketCurrent'
    | 'onSessionExpired'
    | 'requestAccountRecheck'
  >;
  initialForegroundReady: boolean;
  contentWidth: number;
  notify: NotificationRouteRuntimeValue['notify'];
  openAccountSurface: ReturnType<typeof createAccountSurfaceOpener>;
};

export function useNotificationRoute({
  appActive,
  contentSources: { hasCommittedSourceSettings, visibleNotificationSources, persistedNotificationAccess },
  read: {
    notificationFetcher,
    notificationSessionMatches,
    getLinuxDoUserAgent,
    getNodeSeekUserAgent,
    readGateway,
    reconcileAccountStatus,
    forumSessionEpochs,
    accountSessionViewModels,
    sessionsReady
  },
  write: {
    ensureWritableSession,
    isWritableSessionTicketCurrent,
    ensureNodeImageApiKey,
    onSessionExpired,
    requestAccountRecheck
  },
  initialForegroundReady,
  contentWidth,
  notify,
  openAccountSurface
}: NotificationInputs) {
  const notificationsRuntime = useNotificationsRuntime({
    appActive,
    hasCommittedSourceSettings,
    visibleNotificationSources,
    persistedNotificationAccess,
    fetcher: notificationFetcher,
    getLinuxDoUserAgent,
    getNodeSeekUserAgent,
    onSessionExpired,
    requestAccountRecheck,
    openSource: openNotificationsRoute,
    privateAccessAllowed: notificationSessionMatches,
    remoteReady: initialForegroundReady && sessionsReady,
    sessionEpochs: forumSessionEpochs,
    sessions: accountSessionViewModels
  });
  const notificationRouteRuntime = useMemo<NotificationRouteRuntimeValue>(
    () => ({
      ...notificationInboxServices(notificationsRuntime),
      ...notificationSettingsServices(notificationsRuntime),
      composer: {
        ensureNodeImageApiKey,
        ensureWritableSession,
        getDiscourseEmojiUrls: readGateway.getEmojiUrls,
        isWritableSessionTicketCurrent
      },
      contentWidth,
      notify,
      reconcileAccountStatus,
      openAccountSurface: async (source, message, request) => openAccountSurface(source, message, request)
    }),
    [
      contentWidth,
      ensureNodeImageApiKey,
      ensureWritableSession,
      isWritableSessionTicketCurrent,
      notificationsRuntime,
      notify,
      readGateway.getEmojiUrls,
      reconcileAccountStatus,
      openAccountSurface
    ]
  );
  return {
    notificationRouteRuntime,
    onNavigationReady: notificationsRuntime.onNavigationReady,
    hasUnreadNotifications: notificationsRuntime.unreadTotal > 0
  };
}
