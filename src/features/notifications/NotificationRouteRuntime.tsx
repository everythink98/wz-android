import { type ReactNode, useRef } from 'react';
import { useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import type { QueryClient } from '@tanstack/react-query';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { AccountVerificationRequest } from '@/forum/readRecovery';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { ReadGateway } from '@/sources/readGateway';
import type { NotificationsRuntimeValue } from './useNotificationsRuntime';

type NotificationServices = Omit<NotificationsRuntimeValue, 'onNavigationReady' | 'hasUnreadNotifications'>;

export type NotificationRouteRuntimeValue = NotificationServices & {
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

const shared = [
  'initializationError',
  'retryInitialization',
  'visibleNotificationSources',
  'ready',
  'sessions',
  'notify',
  'reconcileAccountStatus'
] as const;
const inboxFields = [
  ...shared,
  'activeSources',
  'clearReadBlock',
  'sourceCleanupFailures',
  'getReadBlock',
  'readBlocks',
  'reportReadError',
  'sessionEpochs',
  'gateway',
  'identityKeys',
  'identitySignature',
  'notificationOpen',
  'refreshSnapshots',
  'setCenterVisible',
  'composer',
  'contentWidth',
  'openAccountSurface'
] as const;
const settingsFields = [
  ...shared,
  'backgroundEnabled',
  'backgroundError',
  'permission',
  'state',
  'openSystemSettings',
  'requestPermission',
  'setGlobalEnabled',
  'setSourceEnabled'
] as const;

export type NotificationInboxRuntime = Pick<NotificationRouteRuntimeValue, (typeof inboxFields)[number]>;
type Settings = Pick<NotificationRouteRuntimeValue, (typeof settingsFields)[number]>;
const providerName = 'NotificationRouteRuntimeProvider';
const { Provider: InboxProvider, useRuntime: useNotificationRouteRuntime } =
  createRouteRuntime<NotificationInboxRuntime>(providerName);
const { Provider: SettingsProvider, useRuntime: useNotificationSettingsRuntime } =
  createRouteRuntime<Settings>(providerName);
export { useNotificationRouteRuntime, useNotificationSettingsRuntime };

// Each surface has a fixed field list. Its subscription changes only when one of those values changes.
function useServices<K extends keyof NotificationRouteRuntimeValue>(
  value: NotificationRouteRuntimeValue,
  fields: readonly K[]
) {
  type Services = Pick<NotificationRouteRuntimeValue, K>;
  const ref = useRef<Services | null>(null);
  const previous = ref.current;
  const services =
    previous && fields.every((key) => Object.is(previous[key], value[key]))
      ? previous
      : (Object.fromEntries(fields.map((key) => [key, value[key]])) as Services);
  useCommitRefValue(ref, services);
  return services;
}

export function NotificationRouteRuntimeProvider({
  value,
  children
}: {
  value: NotificationRouteRuntimeValue;
  children: ReactNode;
}) {
  const inbox = useServices(value, inboxFields);
  const settings = useServices(value, settingsFields);
  return (
    <InboxProvider value={inbox}>
      <SettingsProvider value={settings}>{children}</SettingsProvider>
    </InboxProvider>
  );
}

export function refreshAfterNotificationWrite(
  client: QueryClient,
  runtime: Pick<NotificationInboxRuntime, 'composer' | 'refreshSnapshots'>,
  target: Parameters<typeof forumQueryKeys.notificationSnapshot>[0],
  detailKey?: ReturnType<typeof forumQueryKeys.notificationDetail>
) {
  const refreshes: Promise<unknown>[] = [];
  // List keys omit the session epoch. Check the live session before a late
  // receipt can cancel pagination in a replacement account or login.
  if (runtime.composer.isWritableSessionTicketCurrent(target)) {
    if (detailKey) refreshes.push(client.invalidateQueries({ queryKey: detailKey }));
    refreshes.push(
      client.invalidateQueries({ queryKey: [...forumQueryKeys.notifications(target.source), 'list'] }),
      client.invalidateQueries({ queryKey: [...forumQueryKeys.notifications('all'), 'list'] })
    );
  }
  refreshes.push(runtime.refreshSnapshots(target));
  return Promise.allSettled(refreshes);
}
