import { useEffect, useMemo } from 'react';
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import {
  isLinuxDoCreditAccessError,
  LinuxDoCreditError,
  type LinuxDoCreditAccount,
  type LinuxDoCreditEntry,
  type LinuxDoCreditPage
} from '@/domain/forum/linuxDoCredit';
import type { UserIdentity } from '@/domain/forum/models';
import { resolveForumReadPlan, type ForumReadPlan } from '@/domain/forum/readPlan';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import type { ReadGateway } from '@/sources/readGateway';
import { checkLinuxDoCreditSession } from '@/sources/linuxDoCreditAccess';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { forumQueryKeys } from '@/platform/query/serverState';
import { getQueryEntry } from '@/platform/query/queryEntry';
import { useFirstPageInfiniteQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import { useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { useAccountQueryLifetime } from './useAccountQueryLifetime';

export type LinuxDoCreditGateway = Pick<ReadGateway, 'getLinuxDoCreditAccount' | 'getLinuxDoCreditTransactions'>;

const inactiveCredit = resolveForumReadPlan('linuxdo', 'account-data', false);

export type LinuxDoCreditConnection = {
  open: (originIsFocused?: () => boolean) => void | Promise<void>;
  connectSilently: () => void | Promise<void>;
  busy: boolean;
};

export function useLinuxDoCredit({
  active,
  gateway,
  plan: access,
  user,
  center,
  originIsFocused,
  transactions = false
}: {
  active: boolean;
  gateway: LinuxDoCreditGateway;
  plan: ForumReadPlan | null;
  user: Pick<UserIdentity, 'id' | 'username'> | undefined;
  center: {
    linuxDoCredit: LinuxDoCreditConnection;
    command: (command: Extract<AccountCenterCommand, { type: 'open-linuxdo-verification' }>) => void | Promise<void>;
  };
  originIsFocused?: () => boolean;
  transactions?: boolean;
}) {
  const client = useQueryClient();
  const { connectSilently, busy: connecting } = center.linuxDoCredit;
  const userId = user?.id ?? '';
  const username = user?.username || userId;
  const plan = access ?? inactiveCredit;
  const enabled = active && Boolean(userId && username) && plan.state === 'ready';
  const accountKey = forumQueryKeys.accountData({ plan, userId, kind: 'ldc-account' });
  const ledgerKey = forumQueryKeys.accountData({ plan, userId, kind: 'ldc-transactions' });
  const ownedKeys = transactions ? [accountKey, ledgerKey] : [accountKey];
  // The balance and ledger share one Credit identity. Retire rejected data before
  // another failure can replace the access error, including in the account overview.
  async function readCredit<T>(signal: AbortSignal, relatedKey: QueryKey, read: () => Promise<T>) {
    try {
      return await read();
    } catch (error) {
      if (!signal.aborted && isLinuxDoCreditAccessError(error)) {
        void getQueryEntry(client, relatedKey)?.cancel({ revert: true });
        for (const key of [accountKey, ledgerKey]) {
          const entry = getQueryEntry(client, key);
          if (entry?.state.data !== undefined)
            entry.setState({ data: undefined, dataUpdatedAt: 0, status: 'error', error, isInvalidated: true });
        }
      }
      throw error;
    }
  }
  const account = useQuery({
    queryKey: accountKey,
    enabled: enabled && !transactions,
    queryFn: ({ signal }) =>
      readCredit(signal, ledgerKey, async () => {
        await checkLinuxDoCreditSession(signal);
        return gateway.getLinuxDoCreditAccount({ userId, username, signal }, { plan });
      }),
    gcTime: Infinity,
    refetchOnMount: true,
    retry: false
  });
  const ledgerEnabled = enabled && transactions;
  const [ledger, refreshFirstPage] = useFirstPageInfiniteQuery<LinuxDoCreditPage, number>({
    queryKey: ledgerKey,
    enabled: ledgerEnabled,
    queryFn: ({ signal, pageParam }) =>
      readCredit(signal, accountKey, async () => {
        const entry = getQueryEntry(client, accountKey);
        const before = entry?.state;
        let verified: LinuxDoCreditAccount | undefined;
        // Each page already verifies both identities. Stage the balance until the
        // managed read settles, without overwriting a newer account read or owner.
        function publishBalance() {
          if (
            verified &&
            !signal.aborted &&
            entry &&
            entry === getQueryEntry(client, accountKey) &&
            entry.state === before &&
            entry.state.fetchStatus === 'idle'
          )
            client.setQueryData(accountKey, verified);
        }
        await checkLinuxDoCreditSession(signal);
        try {
          const result = await gateway.getLinuxDoCreditTransactions(
            {
              userId,
              username,
              page: pageParam,
              signal,
              onVerifiedAccount(value) {
                verified = value;
              }
            },
            { plan }
          );
          publishBalance();
          return result;
        } catch (error) {
          if (error instanceof LinuxDoCreditError && !isLinuxDoCreditAccessError(error)) publishBalance();
          throw error;
        }
      }),
    initialPageParam: 1,
    getNextPageParam: (page) => page.nextPage ?? undefined,
    gcTime: Infinity,
    refetchOnMount: true,
    retry: false
  });
  const visit = useAccountQueryLifetime(client, enabled, ownedKeys);
  const refresh = useVisitCallback(visit, async () => {
    await Promise.all(ownedKeys.map((key) => client.cancelQueries({ queryKey: key, exact: true })));
    if (!visit.isCurrent()) return;
    if (transactions) await refreshFirstPage();
    else await client.invalidateQueries({ queryKey: accountKey, exact: true });
  });
  const ledgerError = transactions ? ledger.error : null;
  const blocked =
    plan.state !== 'ready' || isLinuxDoCreditAccessError(account.error) || isLinuxDoCreditAccessError(ledgerError);
  const nextPageFailed = !account.error && transactions && ledger.isFetchNextPageError;
  const loadMore = useVisitCallback(visit, () => {
    if (
      !ledgerEnabled ||
      blocked ||
      account.error ||
      account.isFetching ||
      ledger.isFetching ||
      !ledger.hasNextPage ||
      (ledger.isError && !nextPageFailed)
    )
      return;
    void ledger.fetchNextPage({ cancelRefetch: false });
  });
  const error = ledgerError || account.error;
  const fetching = account.isFetching || (transactions && ledger.isFetching);
  const needsCreditSession = error instanceof LinuxDoCreditError && error.kind === 'authorization-required';
  const forumVerificationRequired = error instanceof LinuxDoCloudflareError;
  const connect = useVisitCallback(visit, () => {
    if (originIsFocused?.() === false) return;
    if (forumVerificationRequired) void center.command({ type: 'open-linuxdo-verification' });
    else void center.linuxDoCredit.open(originIsFocused);
  });
  useEffect(() => {
    if (enabled && !fetching && needsCreditSession) void connectSilently();
  }, [connectSilently, enabled, fetching, needsCreditSession]);
  const entries = useMemo(() => {
    if (blocked || !transactions) return [];
    const unique = new Map<string, LinuxDoCreditEntry>();
    for (const page of ledger.data?.pages ?? []) {
      for (const entry of page.entries) unique.set(entry.id, entry);
    }
    return [...unique.values()];
  }, [blocked, transactions, ledger.data]);
  return {
    account: blocked ? undefined : account.data,
    entries,
    busy: connecting || (enabled && fetching),
    refreshing:
      enabled && (account.isRefetching || (transactions && ledger.isRefetching && !ledger.isFetchingNextPage)),
    loaded: !blocked && Boolean(ledger.data),
    hasMore: !blocked && Boolean(ledger.hasNextPage),
    nextPageFailed,
    error: connecting && needsCreditSession ? null : error,
    forumVerificationRequired,
    connect,
    refresh,
    loadMore
  };
}
