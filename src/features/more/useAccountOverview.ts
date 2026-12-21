import { useCallback } from 'react';
import { useQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { SessionSite, SiteSessionViewModel } from '@/domain/session/siteSessionState';
import type { AccountOverview, NodeSeekAccountOverview } from '@/domain/forum/accountData';
import type { ReadGateway } from '@/sources/readGateway';
import { forumQueryKeys } from '@/platform/query/serverState';
import { nodeSeekAttendanceQuery } from '@/sources/accountAttendance';
import { useAccountQueryLifetime } from './useAccountQueryLifetime';

export type AccountOverviewGateway = Pick<
  ReadGateway,
  | 'getReadPlans'
  | 'getUserDetails'
  | 'getNodeSeekAccountOverview'
  | 'getYaohuoAccountOverview'
  | 'getNodeSeekAttendanceBoard'
>;

function recentNodeSeekHomepage(client: QueryClient, overviewKey: QueryKey, userId: string, sessionEpoch: number) {
  const observed = client.getQueryState<NodeSeekAccountOverview>(forumQueryKeys.nodeSeekHomepage(userId, sessionEpoch));
  const lastOverview = client.getQueryState(overviewKey)?.dataUpdatedAt || 0;
  if (observed && observed.dataUpdatedAt > lastOverview && Date.now() - observed.dataUpdatedAt < 60_000)
    return observed.data;
}

export function useAccountOverview({
  active,
  gateway,
  session,
  site
}: {
  active: boolean;
  gateway: AccountOverviewGateway;
  session: SiteSessionViewModel;
  site: SessionSite;
}) {
  const queryClient = useQueryClient();
  const user = session.currentUser;
  const userId = user?.id || '';
  const { 'user-profile': profilePlan, 'account-data': privatePlan } = gateway.getReadPlans(
    site,
    'user-profile',
    'account-data'
  );
  const identityAvailable = session.hasConfirmedAccount && session.identityTrust === 'confirmed' && Boolean(userId);
  const enabled = active && identityAvailable;
  const showPrivate = identityAvailable && privatePlan.state === 'ready';
  const showProfile = identityAvailable && profilePlan.state === 'ready';
  const profileKey = forumQueryKeys.user(profilePlan, userId);
  const privateKey = forumQueryKeys.accountData({ plan: privatePlan, kind: 'overview', userId });
  const overviewQuery = useQuery<AccountOverview>({
    gcTime: Infinity,
    queryKey: privateKey,
    enabled: enabled && privatePlan.state === 'ready' && site !== 'linuxdo',
    queryFn: ({ signal }) => {
      const context = { plan: privatePlan };
      if (site === 'nodeseek') {
        const homepage = recentNodeSeekHomepage(queryClient, privateKey, userId, privatePlan.sessionEpoch);
        return gateway.getNodeSeekAccountOverview({ userId, signal, ...(homepage ? { homepage } : {}) }, context);
      }
      if (site === 'yaohuo') return gateway.getYaohuoAccountOverview({ userId, signal }, context);
      throw new Error('该站点没有私有概要');
    }
  });
  const readPublicProfile =
    site === 'linuxdo' ||
    !showPrivate ||
    ((overviewQuery.isError || overviewQuery.isSuccess) && !overviewQuery.data?.profile);
  const profileQuery = useQuery({
    gcTime: Infinity,
    queryKey: profileKey,
    enabled: enabled && showProfile && readPublicProfile,
    queryFn: ({ signal }) =>
      gateway.getUserDetails({ source: site, id: userId, username: user?.username, signal }, { plan: profilePlan })
  });
  const board = nodeSeekAttendanceQuery({ gateway, userId, plan: privatePlan });
  const boardQuery = useQuery({
    ...board,
    enabled: enabled && privatePlan.state === 'ready' && site === 'nodeseek'
  });
  const keys = [
    profileKey,
    ...(site === 'linuxdo' ? [] : [privateKey]),
    ...(site === 'nodeseek' ? [board.queryKey] : [])
  ];
  const visit = useAccountQueryLifetime(queryClient, enabled, keys);
  const refreshKeys = useCallback(
    async (targets: readonly QueryKey[]) => {
      if (!visit.isCurrent()) return;
      await Promise.all(
        targets.map((key) =>
          queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: 'active' }, { cancelRefetch: false })
        )
      );
    },
    [visit, queryClient]
  );
  const refresh = () => refreshKeys(keys);
  const retryOverview = () =>
    refreshKeys([...(profileQuery.error ? [profileKey] : []), ...(overviewQuery.error ? [privateKey] : [])]);
  const retryAttendance = () => refreshKeys([board.queryKey]);

  return {
    owner: JSON.stringify([site, userId, privatePlan.sessionEpoch]),
    visit,
    privatePlan,
    profile: (showPrivate ? overviewQuery.data?.profile : undefined) || (showProfile ? profileQuery.data : undefined),
    overview: showPrivate ? overviewQuery.data : undefined,
    board: showPrivate && site === 'nodeseek' ? boardQuery.data : undefined,
    boardBusy: enabled && boardQuery.isFetching,
    boardError: enabled ? boardQuery.error : null,
    boardUpdatedAt: boardQuery.dataUpdatedAt,
    busy: enabled && (profileQuery.isFetching || overviewQuery.isFetching),
    error: (readPublicProfile && profileQuery.error) || overviewQuery.error,
    refresh,
    retryOverview,
    retryAttendance
  };
}
