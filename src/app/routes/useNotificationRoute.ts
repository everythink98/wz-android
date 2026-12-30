import { useMemo } from 'react';
import type { useReaderRuntime } from '../useReaderRuntime';
import type { AccountRuntime as Account } from '@/features/account/accountCapabilities';
import type { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import type { NotificationRouteRuntimeValue } from '@/features/notifications/NotificationRouteRuntime';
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
    | 'checkRestoredAccount'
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
  read,
  write,
  initialForegroundReady,
  contentWidth,
  notify,
  openAccountSurface
}: NotificationInputs) {
  const { onNavigationReady, hasUnreadNotifications, ...services } = useNotificationsRuntime({
    appActive,
    notify,
    hasCommittedSourceSettings,
    visibleNotificationSources,
    persistedNotificationAccess,
    fetcher: read.notificationFetcher,
    checkRestoredAccount: read.checkRestoredAccount,
    getLinuxDoUserAgent: read.getLinuxDoUserAgent,
    getNodeSeekUserAgent: read.getNodeSeekUserAgent,
    onSessionExpired: write.onSessionExpired,
    requestAccountRecheck: write.requestAccountRecheck,
    openSource: openNotificationsRoute,
    privateAccessAllowed: read.notificationSessionMatches,
    remoteReady: initialForegroundReady,
    sessionsReady: read.sessionsReady,
    sessionEpochs: read.forumSessionEpochs,
    sessions: read.accountSessionViewModels
  });
  const { ensureNodeImageApiKey, ensureWritableSession, isWritableSessionTicketCurrent } = write;
  const getDiscourseEmojiUrls = read.readGateway.getEmojiUrls;
  const inbox = useMemo<Pick<NotificationRouteRuntimeValue, 'composer' | 'openAccountSurface'>>(
    () => ({
      composer: { ensureNodeImageApiKey, ensureWritableSession, getDiscourseEmojiUrls, isWritableSessionTicketCurrent },
      openAccountSurface: async (source, message, request) => openAccountSurface(source, message, request)
    }),
    [
      ensureNodeImageApiKey,
      ensureWritableSession,
      getDiscourseEmojiUrls,
      isWritableSessionTicketCurrent,
      openAccountSurface
    ]
  );
  return {
    notificationRouteRuntime: {
      ...services,
      ...inbox,
      contentWidth,
      notify,
      reconcileAccountStatus: read.reconcileAccountStatus
    },
    onNavigationReady,
    hasUnreadNotifications
  };
}
