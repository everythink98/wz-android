import { replaceEqualDeep, type InfiniteData } from '@tanstack/react-query';
import type { SourceErrorInfo } from '@/domain/forum/models';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { createNotificationListReads, NotificationListReadTicket } from './notificationListReads';
import {
  compatibleNotificationRefreshPrefix,
  retainNotificationSourceChains,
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
  const cached = previous as InfiniteData<NotificationListPage, NotificationPageParam> | undefined;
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
          cursor: refreshed.pageParams[pageIndex]?.allCursors?.[candidate] ?? undefined,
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
  if (cached && source === 'all' && retained.size) {
    return replaceEqualDeep(previous, retainNotificationSourceChains(cached, fresh, retained, failures));
  }
  if (cached && source !== 'all' && latestRetries.has(source)) {
    const retainedFrom = retained.get(source) ?? 0;
    if (!retainedFrom) return cached;
    return replaceEqualDeep(previous, {
      pages: [...fresh.pages.slice(0, retainedFrom), ...cached.pages.slice(retainedFrom)],
      pageParams: [...fresh.pageParams.slice(0, retainedFrom), ...cached.pageParams.slice(retainedFrom)]
    });
  }
  return replaceEqualDeep(previous, fresh);
}
