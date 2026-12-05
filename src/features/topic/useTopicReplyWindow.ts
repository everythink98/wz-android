import { useCallback, useEffect, useState } from 'react';
import type { QueryClient, QueryFunction, QueryKey } from '@tanstack/react-query';
import type { ReplyWindowPosition, SourceErrorInfo } from '@/domain/forum/models';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { ReplyRefreshCommand } from './model/types';
import type { ReplyWindowEdge } from './model/replyPagination';

export type ReplyWindowErrorSlot = ReplyWindowEdge | 'refresh';
export type ReplyRetryMode = 'query' | 'whole' | 'none' | ReplyRefreshCommand;
export type ReplyFailure = { error: SourceErrorInfo; position: ReplyWindowPosition; retryMode: ReplyRetryMode };
type ReplyWindowFailures = Record<ReplyWindowErrorSlot, ReplyFailure | null>;
const EMPTY_FAILURES: ReplyWindowFailures = { start: null, end: null, refresh: null };
export type ReplyWindowRun = Readonly<{ isCurrent: () => boolean; ownsIntent: () => boolean }>;
export type RouteRequest = Readonly<{ key: string; queryIdentity: string }>;
type RouteTarget =
  | { phase: 'empty' }
  | { phase: 'pending'; request: RouteRequest }
  | { phase: 'awaiting-verification'; request: RouteRequest; present: () => void }
  | { phase: 'settled'; request: RouteRequest };

function createWindowLifecycle(activeScope: () => string) {
  let currentRun: ReplyWindowRun | null = null;
  let location: { run: ReplyWindowRun; queryKey: readonly unknown[] } | null = null;
  let route: RouteTarget = { phase: 'empty' };
  const ownedCaches = new Map<string, readonly unknown[]>();
  const isPendingRoute = (request: RouteRequest) =>
    (route.phase === 'pending' || route.phase === 'awaiting-verification') && route.request === request;
  const beginRead = (scope: string) => {
    const run: ReplyWindowRun = {
      isCurrent: () => run.ownsIntent() && activeScope() === scope,
      ownsIntent: () => currentRun === run
    };
    currentRun = run;
    return run;
  };
  return {
    beginRead,
    invalidate() {
      currentRun = null;
    },
    beginLocation(scope: string, queryKey: readonly unknown[]) {
      const run = beginRead(scope);
      location = { run, queryKey };
      return run;
    },
    cancelLocation() {
      const owned = location;
      location = null;
      if (owned?.run === currentRun) currentRun = null;
      return owned?.queryKey;
    },
    trackRouteQueries(queryKey: readonly unknown[]) {
      ownedCaches.set(JSON.stringify(queryKey), queryKey);
    },
    releaseRouteQueries(remove: (key: readonly unknown[]) => void) {
      ownedCaches.forEach(remove);
      ownedCaches.clear();
    },
    hasRoute(key: string) {
      return route.phase !== 'empty' && route.request.key === key;
    },
    routeQueryChanged(key: string, queryIdentity: string) {
      return route.phase !== 'empty' && route.request.key === key && route.request.queryIdentity !== queryIdentity;
    },
    abandonPendingRoute() {
      if (route.phase === 'pending' || route.phase === 'awaiting-verification') route = { phase: 'empty' };
    },
    retireChangedRoute(key: string, queryIdentity: string) {
      if (route.phase !== 'pending' && route.phase !== 'awaiting-verification') return false;
      if (route.request.key !== key) route = { phase: 'empty' };
      else if (route.request.queryIdentity !== queryIdentity) {
        // A new order loads its own window without repeating the old route's target search.
        route = { phase: 'settled', request: route.request };
        return true;
      }
      return false;
    },
    forgetRouteWindow(queryIdentity: string) {
      if (route.phase === 'settled' && route.request.queryIdentity === queryIdentity) route = { phase: 'empty' };
    },
    beginRoute(key: string, queryIdentity: string) {
      const request = { key, queryIdentity };
      route = { phase: 'pending', request };
      return request;
    },
    isPendingRoute,
    deferRouteVerification(request: RouteRequest, present: () => void) {
      if (route.phase === 'pending' && route.request === request) {
        route = { phase: 'awaiting-verification', request, present };
      }
    },
    resumeDeferredRouteVerification(key: string, queryIdentity: string) {
      if (
        route.phase !== 'awaiting-verification' ||
        route.request.key !== key ||
        route.request.queryIdentity !== queryIdentity
      )
        return false;
      const { request, present } = route;
      route = { phase: 'pending', request };
      present();
      return true;
    },
    settleRoute(request: RouteRequest) {
      if (!isPendingRoute(request)) return false;
      route = { phase: 'settled', request };
      return true;
    }
  };
}

export function useTopicReplyWindow(orderScope: string, activeScope: () => string) {
  const [lifecycle] = useState(() => createWindowLifecycle(activeScope));
  const [failuresByKey, setFailures] = useState<Record<string, ReplyWindowFailures>>({});
  const recordFailure = useCallback(
    (slot: ReplyWindowErrorSlot, failure: ReplyFailure | null) => {
      setFailures((current) => ({
        ...current,
        [orderScope]: { ...(current[orderScope] || EMPTY_FAILURES), [slot]: failure }
      }));
    },
    [orderScope]
  );
  const clearErrors = useCallback(
    (edgesOnly = false) => {
      setFailures((current) => ({
        ...current,
        [orderScope]: edgesOnly
          ? { ...(current[orderScope] || EMPTY_FAILURES), start: null, end: null }
          : EMPTY_FAILURES
      }));
    },
    [orderScope]
  );
  const clearAllErrors = useCallback(() => setFailures({}), []);
  return {
    lifecycle,
    failures: failuresByKey[orderScope] || EMPTY_FAILURES,
    recordFailure,
    clearErrors,
    clearAllErrors
  };
}

export function useTopicReplyWindowPrefetch<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  enabled: boolean,
  prepare: () => QueryFunction<T> | undefined
) {
  const latest = useCommittedRef(prepare);
  useEffect(() => {
    if (!enabled) return;
    const queryFn = latest.current();
    if (!queryFn) return;
    void queryClient.prefetchQuery({ queryKey, queryFn });
    return () => queryClient.removeQueries({ queryKey, exact: true });
  }, [enabled, latest, queryClient, queryKey]);
}
