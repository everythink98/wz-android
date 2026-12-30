import { replaceEqualDeep, type InfiniteData } from '@tanstack/react-query';
import type { SourceErrorInfo } from '@/domain/forum/models';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { createNotificationListReads, NotificationListReadTicket } from './notificationListReads';
import {
  compatibleNotificationRefreshPrefix,
  notificationPageCursor,
  retainNotificationSourceChains,
  type NotificationListData,
  type NotificationListPage,
  type NotificationPageParam
} from './notificationPagination';

// Refresh evidence belongs to this fetch until structuralSharing commits its source chains.
export const refreshPage = Symbol('notification-refresh-page');
export type NotificationRefreshPage = NotificationListPage & {
  [refreshPage]?: {
    ticket: NotificationListReadTicket;
    retaining: ReadonlySet<NotificationSource>;
    failures: NotificationListPage['errors'];
  };
};

export function mergeRefreshedNotificationPages(
  previous: unknown,
  incoming: unknown,
  source: 'all' | NotificationSource,
  newerSourceRetry: ReturnType<typeof createNotificationListReads>['newerSourceRetry']
) {
  const refreshed = incoming as InfiniteData<NotificationRefreshPage, NotificationPageParam>;
  if (!refreshed.pages.some((page) => page[refreshPage])) return replaceEqualDeep(previous, incoming);
  const cached = previous as NotificationListData | undefined;
  const retained = new Map<NotificationSource, number>();
  const failures = new Map<
    NotificationSource,
    { pageIndex: number; error: SourceErrorInfo; cursor?: string; seq: number }
  >();
  const latestRetries = new Map<NotificationSource, NonNullable<ReturnType<typeof newerSourceRetry>>>();
  const pages = refreshed.pages.map((page, pageIndex) => {
    const { [refreshPage]: state, ...data } = page;
    if (!state) return page;
    const { ticket, retaining } = state;
    for (const candidate of retaining) retained.set(candidate, 0);
    for (const candidate of ticket.requestedSources) {
      const retry = newerSourceRetry(ticket, candidate);
      if (retry) latestRetries.set(candidate, retry);
      const error = state.failures[candidate];
      if (error && !failures.has(candidate))
        failures.set(candidate, {
          pageIndex,
          error,
          cursor: notificationPageCursor(refreshed.pageParams[pageIndex], source, candidate) ?? undefined,
          seq: ticket.seq
        });
    }
    return data;
  });
  const fresh = { pages, pageParams: refreshed.pageParams };
  for (const [candidate, failure] of failures) {
    retained.set(candidate, failure.pageIndex);
  }
  for (const [candidate, retry] of latestRetries) {
    failures.delete(candidate);
    if (cached) {
      retained.set(candidate, compatibleNotificationRefreshPrefix(cached, fresh, candidate, source === 'all', retry));
    }
  }
  if (cached && retained.size) {
    return replaceEqualDeep(previous, retainNotificationSourceChains(cached, fresh, retained, failures, source));
  }
  return replaceEqualDeep(previous, fresh);
}
