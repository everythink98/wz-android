import { useMemo } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { AccountVerificationRequest } from '@/platform/query/readRecovery';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { ReadGateway } from '@/sources/readGateway';
import type { NotificationsRuntimeValue } from './useNotificationsRuntime';

type NotificationServices = Omit<NotificationsRuntimeValue, 'onNavigationReady' | 'unreadTotal'>;

function sharedNotificationServices(runtime: NotificationServices) {
  return {
    initializationError: runtime.initializationError,
    retryInitialization: runtime.retryInitialization,
    visibleNotificationSources: runtime.visibleNotificationSources,
    ready: runtime.ready,
    sessions: runtime.sessions
  };
}

export function notificationInboxServices(runtime: NotificationServices) {
  return {
    ...sharedNotificationServices(runtime),
    activeSources: runtime.activeSources,
    clearReadBlock: runtime.clearReadBlock,
    sourceCleanupFailures: runtime.sourceCleanupFailures,
    getReadBlock: runtime.getReadBlock,
    reportReadError: runtime.reportReadError,
    sessionEpochs: runtime.sessionEpochs,
    gateway: runtime.gateway,
    identityKeys: runtime.identityKeys,
    identitySignature: runtime.identitySignature,
    refreshSnapshots: runtime.refreshSnapshots,
    setCenterVisible: runtime.setCenterVisible
  };
}

export function notificationSettingsServices(runtime: NotificationServices) {
  return {
    ...sharedNotificationServices(runtime),
    backgroundEnabled: runtime.backgroundEnabled,
    backgroundError: runtime.backgroundError,
    permission: runtime.permission,
    state: runtime.state,
    openSystemSettings: runtime.openSystemSettings,
    requestPermission: runtime.requestPermission,
    setGlobalEnabled: runtime.setGlobalEnabled,
    setSourceEnabled: runtime.setSourceEnabled
  };
}

export type NotificationInboxRuntime = ReturnType<typeof notificationInboxServices> & {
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
    request?: AccountVerificationRequest
  ) => Promise<boolean | void>;
};

export type NotificationRouteRuntimeValue = NotificationInboxRuntime & ReturnType<typeof notificationSettingsServices>;

const { Provider: NotificationRouteRuntimeProvider, useRuntime: useNotificationInputs } =
  createRouteRuntime<NotificationRouteRuntimeValue>('NotificationRouteRuntimeProvider');
export { NotificationRouteRuntimeProvider };

export function useNotificationRouteRuntime(): NotificationInboxRuntime {
  const inputs = useNotificationInputs();
  return useMemo(
    () => ({
      ...notificationInboxServices(inputs),
      composer: inputs.composer,
      contentWidth: inputs.contentWidth,
      notify: inputs.notify,
      reconcileAccountStatus: inputs.reconcileAccountStatus,
      openAccountSurface: inputs.openAccountSurface
    }),
    [inputs]
  );
}

export function useNotificationSettingsRuntime() {
  const inputs = useNotificationInputs();
  return useMemo(() => ({ ...notificationSettingsServices(inputs), notify: inputs.notify }), [inputs]);
}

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
