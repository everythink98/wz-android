import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { hashKey, type QueryClient, type QueryFunction, type QueryKey } from '@tanstack/react-query';
import type { ReplyOrder, ReplyWindowPosition, SourceErrorInfo } from '@/domain/forum/models';
import { markQueryStale } from '@/platform/query/queryEntry';
import { forumQueryKeys, forumReplyWindowOwner } from '@/platform/query/serverState';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { ReplyRefreshCommand } from './model/types';
import type { ReplyWindow, ReplyWindowEdge } from './model/replyPagination';

type ReplyWindowErrorSlot = ReplyWindowEdge | 'refresh';
export type RefreshRequest = ReplyRefreshCommand | { kind: 'whole'; silent?: boolean };
export type ReplyFailure = {
  error: SourceErrorInfo;
  retry: RefreshRequest | { kind: 'edge'; edge: ReplyWindowEdge; position: ReplyWindowPosition };
};
type ReplyWindowFailures = Record<ReplyWindowErrorSlot, ReplyFailure | null>;
const EMPTY_FAILURES: ReplyWindowFailures = { start: null, end: null, refresh: null };
export type ReplyWindowRun = Readonly<{ isCurrent: () => boolean; ownsIntent: () => boolean }>;
type ReplySearchChoice = { isCurrent: () => boolean; proceed: () => void };
type ActiveLocation = { run: ReplyWindowRun; queryKey: readonly unknown[] } & (
  { phase: 'scanning' } | { phase: 'awaiting-choice'; resolve: (proceed: boolean) => void }
);

function createWindowLifecycle(publishChoice: (choice: ReplySearchChoice | null) => void) {
  let currentRun: ReplyWindowRun | null = null;
  let location: ActiveLocation | null = null;
  const finishChoice = (proceed: boolean) => {
    if (location?.phase !== 'awaiting-choice') return;
    const { run, queryKey, resolve } = location;
    location = { phase: 'scanning', run, queryKey };
    publishChoice(null);
    resolve(proceed && run.isCurrent());
  };
  const beginRead = (ownsVisit: () => boolean) => {
    finishChoice(false);
    const run: ReplyWindowRun = {
      isCurrent: () => run.ownsIntent() && ownsVisit(),
      ownsIntent: () => currentRun === run
    };
    currentRun = run;
    return run;
  };
  return {
    beginRead,
    invalidate() {
      finishChoice(false);
      currentRun = null;
    },
    beginLocation(ownsVisit: () => boolean, queryKey: readonly unknown[]) {
      const run = beginRead(ownsVisit);
      location = { phase: 'scanning', run, queryKey };
      return run;
    },
    waitForContinuation(run: ReplyWindowRun): Promise<boolean> {
      if (location?.phase !== 'scanning' || location.run !== run || !run.isCurrent()) return Promise.resolve(false);
      const { queryKey } = location;
      return new Promise((resolve) => {
        const choice = { phase: 'awaiting-choice', run, queryKey, resolve } as const;
        location = choice;
        publishChoice({
          isCurrent: run.isCurrent,
          proceed: () => {
            if (location === choice) finishChoice(true);
          }
        });
      });
    },
    dismissContinuation() {
      finishChoice(false);
    },
    cancelLocation() {
      finishChoice(false);
      const owned = location;
      location = null;
      if (owned?.run === currentRun) currentRun = null;
      return owned?.queryKey;
    }
  };
}

export function useTopicReplyWindow(
  client: QueryClient,
  topic: QueryKey,
  readScope: string,
  order: ReplyOrder,
  focused: boolean
) {
  const [searchChoice, publishChoice] = useState<ReplySearchChoice | null>(null);
  const [lifecycle] = useState(() => createWindowLifecycle(publishChoice));
  // A route owns an order only after it publishes a confirmed window. Cache
  // eviction must not silently switch readers or editors back to another route.
  const owner = useId();
  const scope = hashKey([topic, readScope]);
  const orderScope = scope + order;
  const [owned, setOwned] = useState<Partial<Record<ReplyOrder, string>>>({});
  const { active, local, shared, otherKey } = useMemo(() => {
    const other = order === 'oldest' ? 'newest' : 'oldest';
    const shared = forumQueryKeys.replies(topic, order, readScope);
    const local = forumQueryKeys.replies(topic, order, readScope, owner);
    return {
      shared,
      local,
      active: owned[order] === scope ? local : shared,
      otherKey: forumQueryKeys.replies(topic, other, readScope, owned[other] === scope ? owner : undefined)
    };
  }, [topic, readScope, owner, owned, scope, order]);
  const ownsQuery = useCallback(
    ({ queryKey }: { queryKey: QueryKey }) => forumReplyWindowOwner(queryKey) === owner,
    [owner]
  );
  useEffect(() => {
    if (!focused) void client.cancelQueries({ predicate: ownsQuery });
  }, [client, focused, ownsQuery]);
  useEffect(() => () => client.removeQueries({ predicate: ownsQuery }), [client, ownsQuery]);
  const publish = useCallback(
    (
      window: ReplyWindow | ((previous?: ReplyWindow) => ReplyWindow | undefined),
      isolate?: { openingStale: boolean }
    ) => {
      client.setQueryData<ReplyWindow>(isolate ? local : active, window);
      if (!isolate) return;
      if (isolate.openingStale) markQueryStale(client, shared);
      setOwned((current) => (current[order] === scope ? current : { ...current, [order]: scope }));
    },
    [active, client, local, order, scope, shared]
  );
  const [entry, setEntry] = useState({ orderScope, settled: false });
  if (entry.orderScope !== orderScope) setEntry({ orderScope, settled: false });
  const setEntrySettled = useCallback(
    (settled: boolean) =>
      setEntry((current) =>
        current.orderScope === orderScope && current.settled !== settled ? { orderScope, settled } : current
      ),
    [orderScope]
  );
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
    (mode: 'edges' | 'current' | 'all' = 'current') => {
      if (mode === 'all') return setFailures({});
      setFailures((current) => ({
        ...current,
        [orderScope]:
          mode === 'edges' ? { ...(current[orderScope] || EMPTY_FAILURES), start: null, end: null } : EMPTY_FAILURES
      }));
    },
    [orderScope]
  );
  return {
    key: active,
    otherKey,
    localKey: local,
    owner: active === local ? owner : undefined,
    publish,
    lifecycle,
    searchChoice,
    entrySettled: entry.settled,
    setEntrySettled,
    failures: failuresByKey[orderScope] || EMPTY_FAILURES,
    recordFailure,
    clearErrors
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
