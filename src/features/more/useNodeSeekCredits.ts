import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type {
  NodeSeekCreditCurrency,
  NodeSeekCreditPage,
  NodeSeekStardustCreditPage
} from '@/domain/forum/accountData';
import type { ReadGateway } from '@/sources/readGateway';
import { forumQueryKeys } from '@/platform/query/serverState';
import { useFirstPageInfiniteQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import { useCommitRefValue } from '@/ui/hooks/useCommittedRef';
import { useVisitCallback, type ScopedVisit } from '@/ui/hooks/useScopedVisit';
import { creditTimeZone, summarizeCredits } from './nodeSeekCredits';
import { useAccountQueryLifetime } from './useAccountQueryLifetime';

export type NodeSeekCreditsGateway = Pick<
  ReadGateway,
  'getReadPlan' | 'getNodeSeekCredits' | 'getNodeSeekStardustCredits'
>;

type CreditPage = NodeSeekCreditPage | NodeSeekStardustCreditPage;
type CreditRefreshState = { visit: ScopedVisit; phase: 'idle' | 'refreshing'; autoPageDay: number | null };

export function useNodeSeekCredits({
  active,
  gateway,
  userId,
  currency = 'coin'
}: {
  active: boolean;
  gateway: NodeSeekCreditsGateway;
  userId: string;
  currency?: NodeSeekCreditCurrency;
}) {
  const queryClient = useQueryClient();
  const plan = gateway.getReadPlan('nodeseek', 'account-data');
  const enabled = active && plan.state === 'ready';
  const key = forumQueryKeys.accountData({ plan, kind: currency === 'coin' ? 'credits' : 'stardust-credits', userId });
  const [ledger, refreshFirstPage] = useFirstPageInfiniteQuery<CreditPage, number>({
    queryKey: key,
    queryFn: ({ signal, pageParam }): Promise<CreditPage> =>
      currency === 'coin'
        ? gateway.getNodeSeekCredits({ userId, page: pageParam, signal }, { plan })
        : gateway.getNodeSeekStardustCredits(
            { userId, ...(pageParam > 0 ? { beforeId: pageParam } : {}), signal },
            { plan }
          ),
    initialPageParam: currency === 'coin' ? 1 : 0,
    getNextPageParam: (page) => ('nextPage' in page ? page.nextPage : page.nextBeforeId) ?? undefined,
    enabled,
    refetchOnMount: currency === 'coin',
    gcTime: Infinity,
    retry: false
  });
  const { fetchNextPage } = ledger;
  const visit = useAccountQueryLifetime(queryClient, enabled, [key]);
  const todayTimestamp = new Date().setHours(0, 0, 0, 0);
  // A new read may fill in today's records. A cached partial ledger needs an explicit refresh.
  const start = (): CreditRefreshState => ({
    visit,
    phase: 'idle',
    autoPageDay: enabled && !ledger.data ? todayTimestamp : null
  });
  const [refreshState, setRefreshState] = useState(start);
  if (refreshState.visit !== visit) setRefreshState(start());
  const current = useRef(refreshState);
  useCommitRefValue(current, refreshState);
  function publish(next: CreditRefreshState) {
    current.current = next;
    setRefreshState(next);
  }
  const refreshing = refreshState.phase === 'refreshing';
  const canAutomaticallyPaginate = refreshState.autoPageDay === todayTimestamp;
  const localTimeZone = creditTimeZone();
  const summary = useMemo(
    () =>
      summarizeCredits({
        pages: ledger.data?.pages,
        hasMore: Boolean(ledger.hasNextPage),
        localTimeZone,
        now: new Date(todayTimestamp)
      }),
    [ledger.data, ledger.hasNextPage, todayTimestamp, localTimeZone]
  );

  useEffect(() => {
    if (
      !enabled ||
      !canAutomaticallyPaginate ||
      !ledger.data ||
      !summary.ordered ||
      !summary.consistent ||
      summary.today.complete ||
      !ledger.hasNextPage ||
      ledger.isFetching ||
      ledger.isError ||
      refreshing
    )
      return;
    void fetchNextPage({ cancelRefetch: false });
  }, [
    enabled,
    canAutomaticallyPaginate,
    ledger.data,
    fetchNextPage,
    ledger.hasNextPage,
    ledger.isError,
    ledger.isFetching,
    refreshing,
    summary.ordered,
    summary.consistent,
    summary.today.complete
  ]);

  const refresh = useVisitCallback(visit, async () => {
    if (current.current.phase === 'refreshing') return;
    let { autoPageDay } = current.current;
    publish({ visit, phase: 'refreshing', autoPageDay });
    try {
      await queryClient.cancelQueries({ queryKey: key, exact: true });
      if (!visit.isCurrent()) return;
      const result = await refreshFirstPage();
      if (!result.isError) autoPageDay = new Date().setHours(0, 0, 0, 0);
    } finally {
      if (visit.isCurrent()) publish({ visit, phase: 'idle', autoPageDay });
    }
  });

  const loadMore = useVisitCallback(visit, () => {
    if (ledger.isFetching || !ledger.hasNextPage || ledger.isRefetchError || current.current.phase === 'refreshing')
      return;
    void fetchNextPage({ cancelRefetch: false });
  });

  return {
    currency,
    summary,
    error: ledger.error,
    busy: ledger.isFetching,
    refreshing,
    loaded: Boolean(ledger.data),
    hasMore: Boolean(ledger.hasNextPage),
    nextPageFailed: ledger.isFetchNextPageError,
    loadMore,
    refresh
  };
}
